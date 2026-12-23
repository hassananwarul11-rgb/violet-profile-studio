#!/usr/bin/env python3
"""Orbit Browser desktop app. Engine download + launch + auto-update."""
import base64, hashlib, json, os, random, select, shutil, socket, sqlite3, string, subprocess, sys, threading, time, urllib.error, urllib.parse, urllib.request, uuid, zipfile, zlib
from datetime import datetime
from pathlib import Path

from PyQt6.QtCore import Qt, QSize, QTimer, QEvent, QPoint, QPointF, QPropertyAnimation, QEasingCurve, QRectF
from PyQt6.QtGui import QAction, QBrush, QColor, QFont, QFontMetrics, QIcon, QKeySequence, QLinearGradient, QPainter, QPainterPath, QPen, QPixmap, QPolygonF, QShortcut
from PyQt6.QtWidgets import (
    QApplication, QCheckBox, QComboBox, QDialog, QFormLayout, QFrame,
    QGridLayout, QHBoxLayout, QHeaderView, QLabel, QLineEdit, QListWidget,
    QListWidgetItem, QMainWindow, QPushButton, QScrollArea,
    QFileDialog, QGraphicsDropShadowEffect, QMenu, QProgressBar, QSpinBox, QStackedWidget, QSystemTrayIcon, QTableWidget, QTableWidgetItem, QTabWidget,
    QTextEdit, QVBoxLayout, QWidget, QWidgetAction,
)

APP_VERSION = "1.0.3"
# Resources (icon/video/extensions) ship with the program; user data lives in
# AppData so Program Files stays clean and updates never touch profiles.
BASE = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
EXE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else BASE
USER_DIR = Path(os.environ.get("ORBIT_DATA_DIR") or
                Path(os.environ.get("APPDATA") or Path.home()) / "Orbit Browser")
DATA_FILE = USER_DIR / "data.json"
CACHE_DIR = USER_DIR / "cache"
SERVER_URL = "https://orbit-browser.pubstats.workers.dev"

ENGINE_DIR = USER_DIR / "engine" / "OrbitBrowser"
ENGINE_EXE = ENGINE_DIR / "OrbitBrowser.exe"
PROFILES_DIR = USER_DIR / "profiles"
ENGINE_VERSION = "159.0.8154.34"
ENGINE_ZIP_SHA256 = "1815bbd0485874b84061fbca0e9c194ec8365c9e262c6e878e9b6c96ee7bcd05"
# Engine and app updates come through our server: no key/token on user PCs.
ENGINE_DOWNLOAD_URL = SERVER_URL + "/api/engine-download"
APP_VERSION_URL = SERVER_URL + "/api/app-version"

def _migrate_legacy_data():
    """First installed run: copy raw-app data/profiles/engine into AppData.
    Legacy files are copied, never moved or deleted."""
    try:
        USER_DIR.mkdir(parents=True, exist_ok=True)
        if DATA_FILE.exists():
            return
        candidates = [BASE, EXE_DIR, Path(r"I:\Orbit Browser app\app")]
        env_legacy = os.environ.get("ORBIT_LEGACY_DIR")
        if env_legacy:
            candidates.insert(0, Path(env_legacy))
        for legacy in candidates:
            try:
                if legacy.resolve() == USER_DIR.resolve():
                    continue
            except OSError:
                continue
            if not (legacy / "data.json").exists():
                continue
            shutil.copy2(legacy / "data.json", DATA_FILE)
            for name in ("profiles", "engine", "account"):
                src, dst = legacy / name, USER_DIR / name
                if src.is_dir() and not dst.exists():
                    shutil.copytree(src, dst)
            break
    except OSError:
        pass

_migrate_legacy_data()
for _d in (USER_DIR, CACHE_DIR, PROFILES_DIR):
    try: _d.mkdir(parents=True, exist_ok=True)
    except OSError: pass
_ALIAS_ANCHORS = {"nvidia": "windows-d3d11-nvidia-0947761dfbe9",
                  "intel": "windows-d3d11-intel-79dfeb5b4f99",
                  "qualcomm": "windows-d3d11-qualcomm-6388f9914f3f"}
# Same seed resolution weights as Meta Orbit (browser_core.py).
_ALIAS_RESOLUTIONS = (((1920, 1080), 40), ((1366, 768), 15), ((1536, 864), 12),
                      ((1440, 900), 8), ((1600, 900), 8), ((2560, 1440), 10),
                      ((1280, 720), 7))

def engine_installed():
    return ENGINE_EXE.exists() and ENGINE_EXE.stat().st_size > 1000000

def _bucket(seed, salt):
    return (((int(seed or 0) ^ salt) * 2654435761) >> 16) % 100

def profile_seed(profile):
    if profile.get("seed"):
        return int(profile["seed"])
    return zlib.crc32(f"{profile.get('id','')}:{profile.get('name','')}".encode()) & 0x7FFFFFFF

def alias_resolution(seed):
    x = _bucket(seed, 0x9E3779B9); acc = 0
    for res, w in _ALIAS_RESOLUTIONS:
        acc += w
        if x < acc:
            return res
    return (1920, 1080)

def alias_cores(preset, seed):
    # Meta Orbit caps cores at 8; 8-core profiles split 60/25/15 by seed.
    cores = min(int(preset or 8), 8)
    if cores != 8:
        return cores
    x = _bucket(seed, 0x85EBCA6B)
    return 8 if x < 60 else (6 if x < 85 else 4)

def alias_anchor(vendor_text, seed):
    v = (vendor_text or "").lower()
    if "nvidia" in v or "geforce" in v or "rtx" in v or "gtx" in v:
        return _ALIAS_ANCHORS["nvidia"]
    if "intel" in v or "uhd" in v or "iris" in v:
        return _ALIAS_ANCHORS["intel"]
    if "qualcomm" in v or "adreno" in v:
        return _ALIAS_ANCHORS["qualcomm"]
    # No AMD anchor in engine: AMD/other maps stable 70% Nvidia / 30% Intel
    return _ALIAS_ANCHORS["nvidia"] if _bucket(seed, 0x27D4EB2F) < 70 else _ALIAS_ANCHORS["intel"]

def download_engine(state):
    """Real download in a thread. state dict: progress/status/error."""
    try:
        state.update(status="downloading", progress=0, error="")
        url = ENGINE_DOWNLOAD_URL
        headers = {"User-Agent": "OrbitBrowser/" + APP_VERSION}
        tmp = USER_DIR / "engine-download.zip"
        h = hashlib.sha256(); done = 0
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=120) as r, open(tmp, "wb") as f:
            total = int(r.headers.get("Content-Length") or 258609418)
            while True:
                chunk = r.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk); h.update(chunk); done += len(chunk)
                state["progress"] = min(99, done * 100 // max(total, 1))
        if h.hexdigest().lower() != ENGINE_ZIP_SHA256:
            state.update(status="error", error="Download verification failed. Please try again.")
            return
        state["progress"] = 99
        extract = USER_DIR / "engine-extract"
        shutil.rmtree(extract, ignore_errors=True); extract.mkdir(parents=True)
        with zipfile.ZipFile(tmp) as z:
            z.extractall(extract)
        exe_root = None
        for root, _dirs, files in os.walk(extract):
            if "OrbitBrowser.exe" in files or "chrome.exe" in files:
                exe_root = Path(root); break
        if exe_root is None:
            state.update(status="error", error="Engine files were not found in the download.")
            return
        shutil.rmtree(ENGINE_DIR, ignore_errors=True)
        ENGINE_DIR.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(exe_root), str(ENGINE_DIR))
        chrome = ENGINE_DIR / "chrome.exe"
        if chrome.exists() and not ENGINE_EXE.exists():
            chrome.rename(ENGINE_EXE)
        shutil.rmtree(extract, ignore_errors=True)
        tmp.unlink(missing_ok=True)
        if not engine_installed():
            state.update(status="error", error="Engine install did not complete.")
            return
        state.update(status="installed", progress=100)
    except Exception as e:
        state.update(status="error", error=f"Engine download failed: {e}")

def clear_profile_cache(profile_id):
    """Delete heavy browser cache inside the real profile; cookies stay.

    Chromium keeps most cache at the profile root (BrowserMetrics,
    CertificateRevocation, component_crx_cache, GrShaderCache, ...),
    not only under Default. Clearing Default alone left ~33 MB behind,
    so both levels are cleared and a closed profile returns to its
    normal near-empty size. Cookies, Local Storage, IndexedDB, Login
    Data, Preferences and Local State are never touched."""
    freed = 0
    profile_root = PROFILES_DIR / str(profile_id)
    cache_names = ("Cache", "Code Cache", "GPUCache", "DawnCache",
                   "DawnGraphiteCache", "DawnWebGPUCache", "ShaderCache",
                   "GrShaderCache", "GraphiteDawnCache", "GPUPersistentCache",
                   "component_crx_cache", "extensions_crx_cache",
                   "BrowserMetrics", "CertificateRevocation",
                   "Subresource Filter", "Crashpad")
    targets = [profile_root / name for name in cache_names]
    targets += [profile_root / "Default" / name for name in cache_names]
    targets += [profile_root / "Default" / "Service Worker" / "CacheStorage",
                profile_root / "Default" / "Service Worker" / "ScriptCache"]
    for target in targets:
        if target.exists():
            for f in target.rglob("*"):
                if f.is_file():
                    try: freed += f.stat().st_size
                    except OSError: pass
            shutil.rmtree(target, ignore_errors=True)
    # The temporary proxy-auth extension holds credentials; never keep it
    # after the profile closes.
    shutil.rmtree(PROFILES_DIR / str(profile_id) / "_orbit_proxy_auth",
                  ignore_errors=True)
    return freed

def clear_profile_session(profile_id):
    """Log the ID out of one profile: clear saved cookies/session/login
    data inside that profile only. The profile itself, its name, group,
    fingerprint and proxy settings are kept. Returns (freed_bytes,
    failed_paths)."""
    root = PROFILES_DIR / str(profile_id) / "Default"
    targets = (
        "Network/Cookies", "Network/Cookies-journal",
        "Cookies", "Cookies-journal",
        "Local Storage", "Session Storage", "IndexedDB", "WebStorage",
        "Storage", "Service Worker", "Sessions",
        "Current Session", "Current Tabs", "Last Session", "Last Tabs",
        "Login Data", "Login Data-journal",
        "Login Data For Account", "Login Data For Account-journal",
        "Web Data", "Web Data-journal",
        "Network/Network Persistent State", "Network/TransportSecurity",
        "Network/Trust Tokens", "Network/Trust Tokens-journal",
        "shared_proto_db", "blob_storage",
    )
    freed = 0
    failed = []
    for name in targets:
        target = root / name
        if not target.exists():
            continue
        try:
            if target.is_dir():
                for f in target.rglob("*"):
                    if f.is_file():
                        try: freed += f.stat().st_size
                        except OSError: pass
                shutil.rmtree(target)
            else:
                freed += target.stat().st_size
                target.unlink()
        except OSError:
            failed.append(name)
    # Temporary proxy-auth extension never survives a logout either.
    shutil.rmtree(PROFILES_DIR / str(profile_id) / "_orbit_proxy_auth",
                  ignore_errors=True)
    return freed, failed

def fmt_bytes(n):
    n = float(n)
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.2f} {unit}"
        n /= 1024

def cache_size():
    total = 0
    if CACHE_DIR.exists():
        for f in CACHE_DIR.rglob("*"):
            if f.is_file():
                try: total += f.stat().st_size
                except OSError: pass
    return total

def clear_cache(profile_id=None):
    """Delete browser cache only. Profiles, cookies and settings are kept."""
    target = CACHE_DIR / profile_id if profile_id else CACHE_DIR
    freed = 0
    if target.exists():
        for f in target.rglob("*"):
            if f.is_file():
                try: freed += f.stat().st_size
                except OSError: pass
        shutil.rmtree(target, ignore_errors=True)
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    return freed

def server_request(method, path, payload=None, token="", timeout=15):
    headers = {"Content-Type": "application/json", "User-Agent": "OrbitBrowser/1.0"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(
        SERVER_URL + path,
        data=json.dumps(payload).encode("utf-8") if payload is not None else None,
        headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8") or "{}")
        except Exception:
            return e.code, {"ok": False, "error": str(e)}

def server_post(path, payload, timeout=12):
    return server_request("POST", path, payload, timeout=timeout)

def _unused_server_post(path, payload, timeout=12):
    req = urllib.request.Request(SERVER_URL + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read().decode("utf-8"))
        except Exception: return e.code, {"ok": False, "error": str(e)}

# ---------- server sync: encrypted profile session ----------
# Session files (cookies + web storage, never cache) are encrypted on this PC
# with a key derived from the account password before upload. The server only
# stores ciphertext. The key lives in memory only, never in data.json.
SESSION_DIRS = ("Local Storage", "Session Storage", "IndexedDB", "WebStorage", "Storage")
SESSION_FILES = ("Network/Cookies", "Network/Cookies-journal", "Cookies", "Cookies-journal")
SESSION_MAX_BYTES = 12 * 1024 * 1024
SENSITIVE_FIELDS = ("cookie", "password", "twofa")

def derive_sync_key(email, password):
    salt = hashlib.sha256(("orbit-browser-sync-v1:" + email.strip().lower()).encode()).digest()
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 200000, dklen=32)

def _aesgcm(key):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    return AESGCM(key)

def encrypt_session(key, profile_id, payload):
    nonce = os.urandom(12)
    ct = _aesgcm(key).encrypt(nonce, json.dumps(payload).encode("utf-8"),
                              ("orbit-profile:" + profile_id).encode())
    return base64.b64encode(nonce + ct).decode()

def decrypt_session(key, profile_id, enc):
    raw = base64.b64decode(enc)
    pt = _aesgcm(key).decrypt(raw[:12], raw[12:], ("orbit-profile:" + profile_id).encode())
    return json.loads(pt.decode("utf-8"))

def session_enc_path(profile_id):
    return PROFILES_DIR / profile_id / "_orbit_session.enc.json"

def session_marker_path(profile_id):
    return PROFILES_DIR / profile_id / "_orbit_session.json"

def read_session_enc(profile_id):
    try:
        return json.loads(session_enc_path(profile_id).read_text(encoding="utf-8"))
    except Exception:
        return None


def _dpapi(data, protect=True):
    """Windows DPAPI protect/unprotect (same Windows user)."""
    import ctypes
    from ctypes import wintypes
    class Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]
    buf = ctypes.create_string_buffer(data, len(data))
    src = Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    dst = Blob()
    fn = ctypes.windll.crypt32.CryptProtectData if protect else ctypes.windll.crypt32.CryptUnprotectData
    if not fn(ctypes.byref(src), None, None, None, None, 0, ctypes.byref(dst)):
        raise OSError("DPAPI failed")
    try:
        return ctypes.string_at(dst.pbData, dst.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(dst.pbData)

def _cookie_key(profile_id):
    """Chromium cookie encryption key from Local State (DPAPI unwrapped)."""
    state = PROFILES_DIR / profile_id / "Local State"
    data = json.loads(state.read_text(encoding="utf-8"))
    enc = base64.b64decode(data["os_crypt"]["encrypted_key"])
    if enc[:5] == b"DPAPI":
        enc = enc[5:]
    return _dpapi(enc, protect=False)

def export_cookies_plain(profile_id):
    """Decrypt cookies to plain rows (stored only inside the encrypted
    session payload, so another PC can restore them with its own key)."""
    db = PROFILES_DIR / profile_id / "Default" / "Network" / "Cookies"
    if not db.exists():
        return []
    try:
        key = _cookie_key(profile_id)
    except Exception:
        return []
    rows = []
    try:
        con = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)
    except Exception:
        return []
    try:
        cols = [r[1] for r in con.execute("PRAGMA table_info(cookies)")]
        keep = [c for c in cols if c not in ("encrypted_value", "value")]
        for row in con.execute("SELECT * FROM cookies"):
            d = dict(zip(cols, row))
            plain = d.get("value") or ""
            enc = d.get("encrypted_value") or b""
            if enc[:3] in (b"v10", b"v11"):
                try:
                    raw = _aesgcm(key).decrypt(enc[3:15], enc[15:], None)
                    # Chrome 127+ prefixes plaintext with SHA256(host_key)
                    if len(raw) > 32 and raw[:32] == hashlib.sha256(
                            (d.get("host_key") or "").encode()).digest():
                        raw = raw[32:]
                    plain = raw.decode("utf-8", "replace")
                except Exception:
                    continue
            elif enc:
                continue  # v20 app-bound: cannot export, file copy still syncs
            item = {c: d.get(c) for c in keep}
            item["value"] = plain
            rows.append(item)
    except Exception:
        return []
    finally:
        con.close()
    return rows

def import_cookies_plain(profile_id, rows):
    """Write plain cookie rows into the profile Cookies DB, encrypted
    with this PC's key. Returns number written."""
    if not rows:
        return 0
    db = PROFILES_DIR / profile_id / "Default" / "Network" / "Cookies"
    if not db.exists():
        return 0
    try:
        key = _cookie_key(profile_id)
    except Exception:
        return 0
    con = sqlite3.connect(str(db))
    written = 0
    try:
        cols = [r[1] for r in con.execute("PRAGMA table_info(cookies)")]
        for item in rows:
            plain = (item.get("value") or "").encode()
            host = item.get("host_key") or ""
            payload = hashlib.sha256(host.encode()).digest() + plain
            nonce = os.urandom(12)
            enc = b"v10" + nonce + _aesgcm(key).encrypt(nonce, payload, None)
            data = {c: item.get(c) for c in cols if c in item and c != "value"}
            data["value"] = ""
            data["encrypted_value"] = enc
            names = [c for c in cols if c in data]
            con.execute(
                f"INSERT OR REPLACE INTO cookies ({','.join(names)}) "
                f"VALUES ({','.join('?' * len(names))})",
                [data[c] for c in names])
            written += 1
        con.commit()
    except Exception:
        return written
    finally:
        con.close()
    return written

def collect_session_payload(profile):
    """Cookies + web storage files + sensitive fields, for encryption.
    Cache folders are never included."""
    root = PROFILES_DIR / profile["id"] / "Default"
    files, total = {}, 0
    candidates = [root / rel for rel in SESSION_FILES]
    for d in SESSION_DIRS:
        base = root / d
        if base.exists():
            candidates += [f for f in base.rglob("*") if f.is_file()]
    for f in candidates:
        if not f.exists() or not f.is_file() or f.name == "LOCK":
            continue  # leveldb LOCK would block the restored profile
        try:
            data = f.read_bytes()
        except OSError:
            continue
        total += len(data)
        if total > SESSION_MAX_BYTES:
            break
        files[f.relative_to(root).as_posix()] = base64.b64encode(data).decode()
    local_state = PROFILES_DIR / profile["id"] / "Local State"
    if local_state.exists():
        try:
            files["../Local State"] = base64.b64encode(local_state.read_bytes()).decode()
        except OSError:
            pass
    fields = {k: profile.get(k, "") for k in SENSITIVE_FIELDS}
    proxy_detail = profile.get("proxy_detail") or {}
    if proxy_detail.get("password"):
        fields["proxy_password"] = proxy_detail["password"]
    return {"files": files, "fields": fields,
            "cookies_plain": export_cookies_plain(profile["id"])}

def harvest_profile_session(profile, key):
    """Encrypt the closed profile's session to its local .enc file.
    Returns saved_at (ms) or None when there is nothing to save."""
    if not key:
        return None
    payload = collect_session_payload(profile)
    if not payload["files"] and not any(payload["fields"].values()):
        return None
    saved_at = int(time.time() * 1000)
    enc = encrypt_session(key, profile["id"], payload)
    session_enc_path(profile["id"]).parent.mkdir(parents=True, exist_ok=True)
    session_enc_path(profile["id"]).write_text(
        json.dumps({"v": 1, "saved_at": saved_at, "enc": enc}), encoding="utf-8")
    session_marker_path(profile["id"]).write_text(
        json.dumps({"saved_at": saved_at}), encoding="utf-8")
    profile["session_saved_at"] = saved_at
    return saved_at

def restore_profile_session(profile, key):
    """Write the encrypted session back into the profile folder (before open).
    Returns True when files were restored."""
    if not key:
        return False
    blob = read_session_enc(profile["id"])
    if not blob or not blob.get("enc"):
        return False
    try:
        payload = decrypt_session(key, profile["id"], blob["enc"])
    except Exception:
        return False
    root = PROFILES_DIR / profile["id"] / "Default"
    for rel, b64 in (payload.get("files") or {}).items():
        if rel == "../Local State":
            target = PROFILES_DIR / profile["id"] / "Local State"
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                target.write_bytes(base64.b64decode(b64))
            except OSError:
                pass
            continue
        parts = rel.replace("\\", "/").split("/")
        if any(part in ("", ".", "..") for part in parts) or parts[-1] == "LOCK":
            continue
        target = root.joinpath(*parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            target.write_bytes(base64.b64decode(b64))
        except OSError:
            pass
    import_cookies_plain(profile["id"], payload.get("cookies_plain") or [])
    fields = payload.get("fields") or {}
    for k in SENSITIVE_FIELDS:
        if fields.get(k):
            profile[k] = fields[k]
    if fields.get("proxy_password") and isinstance(profile.get("proxy_detail"), dict):
        profile["proxy_detail"]["password"] = fields["proxy_password"]
    session_marker_path(profile["id"]).parent.mkdir(parents=True, exist_ok=True)
    session_marker_path(profile["id"]).write_text(
        json.dumps({"saved_at": int(blob.get("saved_at") or 0)}), encoding="utf-8")
    return True

def session_needs_restore(profile):
    blob = read_session_enc(profile["id"])
    if not blob:
        return False
    cookies = PROFILES_DIR / profile["id"] / "Default" / "Network" / "Cookies"
    if not cookies.exists():
        return True
    try:
        marker = json.loads(session_marker_path(profile["id"]).read_text(encoding="utf-8"))
        return int(blob.get("saved_at") or 0) > int(marker.get("saved_at") or 0)
    except Exception:
        return True

def public_profile_data(profile):
    """Profile settings safe to send to the server (no plaintext secrets)."""
    data = json.loads(json.dumps(profile))
    for k in SENSITIVE_FIELDS:
        data.pop(k, None)
    if isinstance(data.get("proxy_detail"), dict):
        data["proxy_detail"].pop("password", None)
    data["status"] = "Ready"
    return data


THEMES = {
    "Violet Orbit":  {"primary": "#7c3aed", "primary2": "#e879f9", "sidebar": "#22104d", "sidebar2": "#2e1666", "bg": "#f6f3fc", "card": "#ffffff", "text": "#16203a", "muted": "#77699c", "line": "#e7def6", "soft": "#f0e8fe", "chip": "#f1ebfc", "deep": "#4c1d95", "side_muted": "#c4b5e8"},
    "Navy Classic":  {"primary": "#1296f0", "primary2": "#38bdf8", "sidebar": "#222933", "sidebar2": "#1a212b", "bg": "#f4f7fb", "card": "#ffffff", "text": "#1f2430", "muted": "#64748b", "line": "#d7e3f2", "soft": "#e8f2fd", "chip": "#dbeafe", "deep": "#0b5fa5", "side_muted": "#a9bdd6"},
    "Teal Emerald":  {"primary": "#0d9488", "primary2": "#2dd4bf", "sidebar": "#0c2b2e", "sidebar2": "#082023", "bg": "#f2faf9", "card": "#ffffff", "text": "#1f2430", "muted": "#5f7370", "line": "#c9e6e0", "soft": "#e0f2f1", "chip": "#ccfbf1", "deep": "#0f766e", "side_muted": "#9fc9c2"},
    "Orange Dark":   {"primary": "#f97316", "primary2": "#fbbf24", "sidebar": "#1c1917", "sidebar2": "#292524", "bg": "#faf6f2", "card": "#ffffff", "text": "#292524", "muted": "#78716c", "line": "#f0dcc6", "soft": "#fff1e6", "chip": "#ffedd5", "deep": "#c2410c", "side_muted": "#d6c2b0"},
    "Light Clean":   {"primary": "#2563eb", "primary2": "#60a5fa", "sidebar": "#eef2f7", "sidebar2": "#e2e8f0", "bg": "#f8fafc", "card": "#ffffff", "text": "#1e293b", "muted": "#64748b", "line": "#d7e0ec", "soft": "#eaf1fe", "chip": "#dbeafe", "deep": "#1d4ed8", "side_muted": "#5b6b82"},
}

def now():
    return datetime.now().strftime("%Y-%m-%d %H:%M")

def default_data():
    return {
        "theme": "Violet Orbit",
        "user": "",
        "current_user": {"name": "", "email": ""},
        "accounts": [{"name": "Demo User", "email": "demo@orbit.local",
                      "password_hash": hashlib.sha256(b"demo123").hexdigest()}],
        "engine": {"status": "not_downloaded", "progress": 0},
        "groups": ["Default Group", "Facebook Team", "Clients"],
        "tags": ["Warm", "New", "VIP"],
        "profiles": [
            {"id": uuid.uuid4().hex[:8], "name": "Sample Profile 1", "platform": "Facebook", "group": "Default Group", "tag": "Warm", "proxy": "No proxy", "created": now(), "fingerprint": {}},
            {"id": uuid.uuid4().hex[:8], "name": "Sample Profile 2", "platform": "Google", "group": "Facebook Team", "tag": "New", "proxy": "No proxy", "created": now(), "fingerprint": {}},
        ],
        "recycle": [],
        "proxies": [],
        "extensions": [
            {"id": "ext-orbit-tools", "name": "Orbit Tools", "version": "1.0.0", "enabled": True, "description": "Built-in Orbit Browser tools.", "profiles": "all"},
            {"id": "ext-cookie-editor", "name": "Cookie Editor", "version": "1.0.0", "enabled": False, "description": "View and edit profile cookies.", "profiles": []},
        ],
        "team": [{"name": "Owner", "email": "owner@orbit.local", "role": "Administrator"}],
        "settings": {"auto_clear_cache": True, "notifications": True, "windows_notifications": True},
        "usage": {"date": "", "opens": 0, "new": 0},
        "limits": {"profiles": 5, "opens": 20, "new": 5},
        "server": {"url": SERVER_URL, "token": "", "email": ""},
        # Persistent sign-in: set on Sign In, cleared ONLY by Logout.
        "session": {},
    }

def load_data():
    if DATA_FILE.exists():
        try:
            d = json.loads(DATA_FILE.read_text(encoding="utf-8"))
            base = default_data(); base.update(d)
            if not base.get("accounts"):
                base["accounts"] = default_data()["accounts"]
            if not isinstance(base.get("engine"), dict):
                base["engine"] = {"status": "not_downloaded", "progress": 0}
            if not isinstance(base.get("current_user"), dict):
                base["current_user"] = {"name": "", "email": base.get("user", "")}
            if not isinstance(base.get("settings"), dict):
                base["settings"] = {"auto_clear_cache": True, "notifications": True, "windows_notifications": True}
            if not isinstance(base.get("server"), dict):
                base["server"] = {"url": SERVER_URL, "token": "", "email": ""}
            if not isinstance(base.get("usage"), dict):
                base["usage"] = {"date": "", "opens": 0, "new": 0}
            if not isinstance(base.get("limits"), dict):
                base["limits"] = {"profiles": 5, "opens": 20, "new": 5}
            # Purani free limits (100/100/10) nayi free limits (5/20/5) par migrate:
            if base.get("limits") == {"profiles": 100, "opens": 100, "new": 10}:
                base["limits"] = {"profiles": 5, "opens": 20, "new": 5}
            if not isinstance(base.get("session"), dict):
                base["session"] = {}
            for e in base.get("extensions", []):
                e.setdefault("id", "ext-" + uuid.uuid4().hex[:8])
                e.setdefault("description", "")
                e.setdefault("profiles", "all" if e.get("enabled") else [])
                if e.get("name") == "Orbit Tools" and not e.get("path"):
                    e["path"] = str(BASE / "extensions" / "orbit-tools")
            return base
        except Exception:
            pass
    d = default_data(); save_data(d); return d

def save_data(d):
    USER_DIR.mkdir(parents=True, exist_ok=True)
    DATA_FILE.write_text(json.dumps(d, indent=2, ensure_ascii=False), encoding="utf-8")

_CURRENT_THEME = dict(THEMES["Violet Orbit"])

def tc(key):
    """Current theme colour (every theme defines every key)."""
    return _CURRENT_THEME.get(key, THEMES["Violet Orbit"].get(key, "#7c3aed"))

def logo_pixmap(color, size=44):
    """Premium Orbit mark: gradient planet, tilted orbit ring, satellite."""
    scale = 4
    big = size * scale
    p = QPixmap(big, big); p.fill(Qt.GlobalColor.transparent)
    q = QPainter(p)
    q.setRenderHint(QPainter.RenderHint.Antialiasing)
    grad = QLinearGradient(0, 0, big, big)
    grad.setColorAt(0, QColor(color))
    grad.setColorAt(1, QColor(tc("primary2")))
    q.setPen(Qt.PenStyle.NoPen); q.setBrush(QBrush(grad))
    inset = big * 0.20
    q.drawEllipse(QRectF(inset, inset, big - 2 * inset, big - 2 * inset))
    # soft highlight
    q.setBrush(QColor(255, 255, 255, 70))
    q.drawEllipse(QRectF(big * 0.30, big * 0.26, big * 0.30, big * 0.20))
    # white core
    q.setBrush(QColor("#ffffff"))
    core = big * 0.13
    q.drawEllipse(QRectF(big / 2 - core, big / 2 - core, 2 * core, 2 * core))
    # tilted orbit ring + satellite
    q.save(); q.translate(big / 2, big / 2); q.rotate(-18)
    pen = QPen(QColor(color)); pen.setWidthF(big * 0.055)
    pen.setCapStyle(Qt.PenCapStyle.RoundCap)
    q.setPen(pen); q.setBrush(Qt.BrushStyle.NoBrush)
    q.drawEllipse(QRectF(-big * 0.46, -big * 0.17, big * 0.92, big * 0.34))
    q.setPen(Qt.PenStyle.NoPen); q.setBrush(QColor(tc("primary2")))
    sat = big * 0.065
    q.drawEllipse(QRectF(big * 0.40 - sat, -sat, 2 * sat, 2 * sat))
    q.setBrush(QColor("#ffffff"))
    q.drawEllipse(QRectF(big * 0.40 - sat * 0.45, -sat * 0.45, sat * 0.9, sat * 0.9))
    q.restore(); q.end()
    return p.scaled(size, size, Qt.AspectRatioMode.KeepAspectRatio,
                    Qt.TransformationMode.SmoothTransformation)


def icon_pixmap(name, color=None, size=20):
    color = color or tc("primary")
    """Crisp premium line icons drawn as vectors (no emoji/glyph icons).
    One consistent stroke style across sidebar, cards, buttons, toasts."""
    scale = 4
    big = size * scale
    p = QPixmap(big, big); p.fill(Qt.GlobalColor.transparent)
    q = QPainter(p)
    q.setRenderHint(QPainter.RenderHint.Antialiasing)
    q.scale(scale, scale)
    col = QColor(color)
    pen = QPen(col); pen.setWidthF(1.8)
    pen.setCapStyle(Qt.PenCapStyle.RoundCap)
    pen.setJoinStyle(Qt.PenJoinStyle.RoundJoin)
    q.setPen(pen); q.setBrush(Qt.BrushStyle.NoBrush)
    u = size / 24.0  # draw in a 24-unit grid
    def pt(x, y): return QPointF(x * u, y * u)
    def line(x1, y1, x2, y2): q.drawLine(pt(x1, y1), pt(x2, y2))
    def circ(cx, cy, r): q.drawEllipse(QRectF((cx - r) * u, (cy - r) * u, 2 * r * u, 2 * r * u))
    def rrect(x, y, w, h, r): q.drawRoundedRect(QRectF(x * u, y * u, w * u, h * u), r * u, r * u)
    def poly(points, fill=False):
        pg = QPolygonF([pt(x, y) for x, y in points])
        if fill:
            q.setBrush(col); q.drawPolygon(pg); q.setBrush(Qt.BrushStyle.NoBrush)
        else:
            q.drawPolygon(pg)
    def arc(x, y, w, h, start, span):
        q.drawArc(QRectF(x * u, y * u, w * u, h * u), int(start * 16), int(span * 16))

    if name in ("profiles", "profile", "orbit"):
        circ(12, 12, 4.2)
        q.save(); q.translate(12 * u, 12 * u); q.rotate(-18)
        q.drawEllipse(QRectF(-10 * u, -3.8 * u, 20 * u, 7.6 * u))
        q.setBrush(col); q.drawEllipse(QRectF(8.6 * u, -1.5 * u, 3 * u, 3 * u))
        q.restore()
    elif name == "group":
        for dy in (0, 5.2, 10.4):
            poly([(12, 3.6 + dy), (20.5, 8 + dy), (12, 12.4 + dy), (3.5, 8 + dy)])
    elif name == "tag":
        poly([(4, 4), (13.5, 4), (20, 10.5), (11, 19.5), (4, 12.5)])
        q.setBrush(col); circ(8.2, 8.2, 1.35); q.setBrush(Qt.BrushStyle.NoBrush)
    elif name in ("recycle", "restored", "undo", "refresh", "reroll"):
        arc(4.5, 4.5, 15, 15, 55, 285)
        poly([(18.6, 3.2), (19.4, 8.6), (14.2, 7.6)])
    elif name in ("proxy", "globe"):
        circ(12, 12, 8.6)
        q.drawEllipse(QRectF(7.6 * u, 3.4 * u, 8.8 * u, 17.2 * u))
        line(3.9, 9, 20.1, 9); line(3.9, 15, 20.1, 15)
    elif name == "extension":
        rrect(5, 7, 13, 13, 3)
        circ(11.5, 7, 2.6)
        q.setBrush(col); circ(11.5, 13.5, 1.5); q.setBrush(Qt.BrushStyle.NoBrush)
    elif name == "team":
        circ(9, 8.2, 3.4)
        arc(3.2, 13.2, 11.6, 9, 15, 150)
        circ(16.8, 9.2, 2.7)
        arc(14.6, 13.8, 7.4, 7.2, 20, 120)
    elif name == "settings":
        circ(12, 12, 3.1)
        import math
        for i in range(8):
            a = math.radians(i * 45)
            line(12 + 5.6 * math.cos(a), 12 + 5.6 * math.sin(a),
                 12 + 8.6 * math.cos(a), 12 + 8.6 * math.sin(a))
    elif name in ("play", "running", "open"):
        rrect(3.6, 3.6, 16.8, 16.8, 4.5)
        poly([(10, 8.2), (16.4, 12), (10, 15.8)], fill=True)
    elif name in ("bell", "bell-off"):
        path = QPainterPath()
        path.moveTo(pt(6, 16.5)); path.lineTo(pt(6, 10.5))
        path.arcTo(QRectF(6 * u, 3.5 * u, 12 * u, 12 * u), 180, -180)
        path.lineTo(pt(18, 16.5)); path.closeSubpath()
        q.drawPath(path)
        line(4, 16.5, 20, 16.5)
        arc(9.6, 17.6, 4.8, 4.4, 180, 180)
        if name == "bell-off":
            line(4.5, 4.5, 19.5, 19.5)
    elif name == "help":
        circ(12, 12, 8.8)
        arc(8.8, 6.8, 6.4, 6.4, 200, -250)
        q.setBrush(col); circ(12, 17.2, 1.25); q.setBrush(Qt.BrushStyle.NoBrush)
    elif name in ("plus", "create", "add"):
        line(12, 5, 12, 19); line(5, 12, 19, 12)
    elif name in ("bolt", "quick"):
        poly([(13.2, 2.8), (5.6, 13.4), (11, 13.4), (9.8, 21.2),
              (18.4, 10.2), (12.8, 10.2)], fill=True)
    elif name in ("import", "download"):
        line(12, 4, 12, 14.5)
        poly([(7.4, 10.6), (12, 15.4), (16.6, 10.6)])
        path = QPainterPath()
        path.moveTo(pt(4.5, 15.5)); path.lineTo(pt(4.5, 19))
        path.lineTo(pt(19.5, 19)); path.lineTo(pt(19.5, 15.5))
        q.drawPath(path)
    elif name == "logout":
        path = QPainterPath()
        path.moveTo(pt(14, 4)); path.lineTo(pt(6.5, 4)); path.lineTo(pt(6.5, 20))
        path.lineTo(pt(14, 20))
        q.drawPath(path)
        line(10.5, 12, 20, 12)
        poly([(16.2, 8.2), (20.2, 12), (16.2, 15.8)])
    elif name in ("delete", "trash", "deleted"):
        line(4.5, 6.5, 19.5, 6.5); line(9.5, 6.5, 9.5, 4); line(14.5, 6.5, 14.5, 4)
        line(9.5, 4, 14.5, 4)
        poly([(6.2, 6.5), (7.4, 20), (16.6, 20), (17.8, 6.5)])
        line(10, 10.5, 10.4, 16.5); line(14, 10.5, 13.6, 16.5)
    elif name == "check":
        poly([(4.5, 12.8), (9.6, 17.8), (19.5, 6.8)])
    elif name in ("close", "x"):
        line(6, 6, 18, 18); line(18, 6, 6, 18)
    elif name == "warning":
        poly([(12, 4), (21, 19.5), (3, 19.5)])
        line(12, 10, 12, 14.6)
        q.setBrush(col); circ(12, 17.3, 1.15); q.setBrush(Qt.BrushStyle.NoBrush)
    elif name == "cache":
        poly([(12, 3.5), (14, 9.4), (20, 12), (14, 14.6), (12, 20.5),
              (10, 14.6), (4, 12), (10, 9.4)], fill=True)
    elif name == "upgrade":
        circ(12, 12, 8.8)
        line(12, 16.8, 12, 7.6)
        poly([(8.2, 11), (12, 7.2), (15.8, 11)])
    elif name == "search":
        circ(11, 11, 7.4); line(16.4, 16.4, 21.2, 21.2)
    elif name == "fingerprint":
        arc(6.5, 5.5, 11, 13, 160, -210)
        arc(8.6, 7.8, 6.8, 9, 160, -210)
        line(12, 11.5, 12, 17.5)
    elif name == "back":
        line(19, 12, 5.5, 12); poly([(9.5, 7.8), (5.3, 12), (9.5, 16.2)])
    elif name == "next":
        line(5, 12, 18.5, 12); poly([(14.5, 7.8), (18.7, 12), (14.5, 16.2)])
    elif name in ("mobile", "phone"):
        rrect(7, 2.5, 10, 19, 2.5)
        line(10.5, 18.6, 13.5, 18.6)
    elif name == "pause":
        line(8.5, 5.5, 8.5, 18.5); line(15.5, 5.5, 15.5, 18.5)
    else:
        circ(12, 12, 7.5)
        q.setBrush(col); circ(12, 12, 2.2); q.setBrush(Qt.BrushStyle.NoBrush)
    q.end()
    return p.scaled(size, size, Qt.AspectRatioMode.KeepAspectRatio,
                    Qt.TransformationMode.SmoothTransformation)


def orbit_icon(name, color=None, size=20):
    return QIcon(icon_pixmap(name, color, size))


def _button_icon_color(b):
    if b.property("danger"):
        return "#dc2626"
    if b.property("primary") or b.property("hero"):
        return "#ffffff"
    return tc("primary")


def refresh_button_icon(b):
    name = b.property("orbit_icon")
    if name:
        b.setIcon(orbit_icon(name, _button_icon_color(b), 19))
        b.setIconSize(QSize(19, 19))


def btn(text, primary=False, danger=False, hero=False, soft=False, icon=None):
    b = QPushButton(text)
    b.setCursor(Qt.CursorShape.PointingHandCursor)
    b.setMinimumHeight(44 if hero else 38)
    b.setProperty("primary", primary or hero); b.setProperty("danger", danger)
    b.setProperty("hero", hero); b.setProperty("soft", soft)
    if icon:
        b.setProperty("orbit_icon", icon)
        refresh_button_icon(b)
    if hero:
        # Soft violet glow under the main call-to-action buttons (demo feel).
        glow = QGraphicsDropShadowEffect(b)
        glow.setBlurRadius(22); glow.setOffset(0, 5)
        _gc = QColor(tc("primary")); _gc.setAlpha(110); glow.setColor(_gc)
        b.setGraphicsEffect(glow)
    return b

def card_title(text, sub=""):
    w = QWidget(); lay = QVBoxLayout(w); lay.setContentsMargins(0, 0, 0, 6)
    t = QLabel(text); t.setObjectName("pageTitle"); lay.addWidget(t)
    if sub:
        s = QLabel(sub); s.setObjectName("muted"); lay.addWidget(s)
    return w


def _orbit_theme(parent):
    w = parent
    while w is not None:
        theme = getattr(w, "theme", None)
        if isinstance(theme, dict) and theme.get("primary"):
            return dict(theme)
        w = w.parent() if hasattr(w, "parent") else None
    return dict(_CURRENT_THEME)


class OrbitMessageDialog(QDialog):
    """Demo-style message popup — replaces every basic message box.

    Frameless rounded card, gradient header with icon badge, soft detail
    rows and gradient buttons. Used for info, warnings, confirmations and
    the Check Proxy result, so no popup in the app looks basic/old.
    """

    KINDS = {
        "success": ("check", "#16a34a", "#22c55e"),
        "info": ("help", None, None),
        "warning": ("warning", "#f59e0b", "#f97316"),
        "danger": ("trash", "#dc2626", "#f97316"),
        "question": ("help", None, None),
        "proxy": ("globe", "#16a34a", "#0d9488"),
        "logout": ("logout", "#dc2626", "#f97316"),
    }

    def __init__(self, parent, title, message, kind="info", details=None,
                 headline="", primary_text="OK", secondary_text=None,
                 danger=False):
        super().__init__(parent)
        self.setWindowTitle(f"{title} - Orbit Browser")
        self.setModal(True)
        self.setWindowFlags(Qt.WindowType.Dialog |
                            Qt.WindowType.FramelessWindowHint)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self._drag_pos = None
        t = _orbit_theme(parent)
        self._t = t
        icon, c1, c2 = self.KINDS.get(kind, self.KINDS["info"])
        c1 = c1 or t["primary"]; c2 = c2 or t["primary2"]
        self.setFixedWidth(480 if details else 440)

        outer = QVBoxLayout(self)
        outer.setContentsMargins(20, 20, 20, 20)
        card = QFrame(); card.setObjectName("orbitMsgCard")
        card.setStyleSheet(
            f"#orbitMsgCard {{ background: white; border: 1px solid {t['line']};"
            " border-radius: 22px; }")
        shadow = QGraphicsDropShadowEffect(card)
        shadow.setBlurRadius(42); shadow.setOffset(0, 14)
        _sc = QColor(t["sidebar"]); _sc.setAlpha(88); shadow.setColor(_sc)
        card.setGraphicsEffect(shadow)
        outer.addWidget(card)
        root = QVBoxLayout(card); root.setContentsMargins(0, 0, 0, 0)
        root.setSpacing(0)

        head = QFrame(); head.setObjectName("orbitMsgHead")
        head.setStyleSheet(
            "#orbitMsgHead { background: qlineargradient(x1:0, y1:0, x2:1, y2:1,"
            f" stop:0 {t['sidebar']}, stop:0.55 {t['primary']}, stop:1 {t['primary2']});"
            " border: none; border-top-left-radius: 22px;"
            " border-top-right-radius: 22px; }")
        hl = QHBoxLayout(head)
        hl.setContentsMargins(22, 18, 14, 18); hl.setSpacing(14)
        badge = QLabel(); badge.setFixedSize(52, 52)
        badge.setPixmap(icon_pixmap(icon, "#ffffff", 27))
        badge.setAlignment(Qt.AlignmentFlag.AlignCenter)
        badge.setStyleSheet(
            "background: qlineargradient(x1:0, y1:0, x2:1, y2:1,"
            f" stop:0 {c1}, stop:1 {c2}); color: white; border-radius: 26px;"
            " border: 2px solid rgba(255,255,255,90);")
        hl.addWidget(badge)
        titles = QVBoxLayout(); titles.setSpacing(2)
        small = QLabel("ORBIT BROWSER")
        small.setStyleSheet("color: rgba(255,255,255,190); font-size: 10px;"
                            " font-weight: 800; letter-spacing: 2px; background: transparent;")
        titles.addWidget(small)
        big = QLabel(title); big.setWordWrap(True)
        big.setStyleSheet("color: white; font-size: 21px; font-weight: 800;"
                          " background: transparent;")
        titles.addWidget(big)
        hl.addLayout(titles, 1)
        close = QPushButton("\u00d7"); close.setFixedSize(32, 32)
        close.setCursor(Qt.CursorShape.PointingHandCursor)
        close.setStyleSheet(
            "QPushButton { background: rgba(255,255,255,38); color: white; border: none;"
            " border-radius: 16px; font-size: 18px; font-weight: 700; padding: 0px; }"
            "QPushButton:hover { background: rgba(255,255,255,80); }")
        close.clicked.connect(self.reject)
        hl.addWidget(close, 0, Qt.AlignmentFlag.AlignTop)
        root.addWidget(head)

        body = QVBoxLayout()
        body.setContentsMargins(24, 20, 24, 22); body.setSpacing(13)
        if headline:
            h = QLabel(headline); h.setWordWrap(True)
            h.setStyleSheet(f"color: {c1}; font-size: 18px; font-weight: 800;"
                            " background: transparent;")
            body.addWidget(h)
        if message:
            m = QLabel(message); m.setWordWrap(True)
            m.setStyleSheet(f"color: {t['text']}; font-size: 14px; font-weight: 600;"
                            " background: transparent;")
            body.addWidget(m)
        if details:
            for label, value in details:
                rowf = QFrame(); rowf.setObjectName("orbitMsgRow")
                rowf.setStyleSheet(
                    f"#orbitMsgRow {{ background: qlineargradient(x1:0, y1:0, x2:0, y2:1,"
                    f" stop:0 #ffffff, stop:1 {t['soft']});"
                    f" border: 1px solid {t['line']}; border-radius: 14px; }}")
                rl = QHBoxLayout(rowf)
                rl.setContentsMargins(15, 10, 15, 10); rl.setSpacing(12)
                lab = QLabel(str(label).upper())
                lab.setFixedWidth(118)
                lab.setStyleSheet(f"color: {t['primary']}; font-size: 11px;"
                                  " font-weight: 800; letter-spacing: 1px;"
                                  " background: transparent;")
                val = QLabel(str(value)); val.setWordWrap(True)
                val.setTextInteractionFlags(
                    Qt.TextInteractionFlag.TextSelectableByMouse)
                val.setStyleSheet(f"color: {t['text']}; font-size: 14px;"
                                  " font-weight: 700; background: transparent;")
                rl.addWidget(lab); rl.addWidget(val, 1)
                body.addWidget(rowf)

        row = QHBoxLayout(); row.setSpacing(10)
        if secondary_text:
            sec = QPushButton(secondary_text)
            sec.setMinimumHeight(46); sec.setMinimumWidth(124)
            sec.setCursor(Qt.CursorShape.PointingHandCursor)
            sec.setStyleSheet(
                "QPushButton { background: white; color: " + t["text"] + ";"
                f" border: 1.5px solid {t['line']}; border-radius: 14px;"
                " font-size: 14px; font-weight: 700; padding: 8px 18px; }"
                f"QPushButton:hover {{ background: {t['soft']};"
                f" border-color: {t['primary']}; color: {t['primary']}; }}")
            sec.setIcon(orbit_icon("close", t["muted"], 17)); sec.setIconSize(QSize(17, 17))
            sec.clicked.connect(self.reject)
            row.addWidget(sec)
        pri = QPushButton(primary_text)
        pri.setMinimumHeight(46); pri.setMinimumWidth(150)
        pri.setCursor(Qt.CursorShape.PointingHandCursor)
        p1, p2 = ("#dc2626", "#f97316") if danger else (t["primary"], t["primary2"])
        pri.setStyleSheet(
            "QPushButton { background: qlineargradient(x1:0, y1:0, x2:1, y2:1,"
            f" stop:0 {p1}, stop:0.72 {p1}, stop:1 {p2}); color: white;"
            f" border: 1px solid {p1}; border-radius: 14px;"
            " font-size: 14px; font-weight: 800; padding: 8px 22px; }"
            "QPushButton:hover { background: qlineargradient(x1:0, y1:0, x2:1, y2:1,"
            f" stop:0 {p1}, stop:0.78 {p1}, stop:1 {p2}); color: white;"
            f" border: 2px solid {p2}; }}")
        glow = QGraphicsDropShadowEffect(pri)
        glow.setBlurRadius(20); glow.setOffset(0, 5)
        _gc = QColor("#dc2626" if danger else t["primary"]); _gc.setAlpha(90 if danger else 110)
        glow.setColor(_gc)
        pri.setGraphicsEffect(glow)
        pri_icon = "logout" if kind == "logout" else ("trash" if danger else "check")
        pri.setIcon(orbit_icon(pri_icon, "#ffffff", 18)); pri.setIconSize(QSize(18, 18))
        pri.clicked.connect(self.accept)
        pri.setDefault(True)
        row.addWidget(pri, 1)
        body.addLayout(row)
        root.addLayout(body)

    def mousePressEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton and event.position().y() < 110:
            self._drag_pos = event.globalPosition().toPoint() - self.frameGeometry().topLeft()
        super().mousePressEvent(event)

    def mouseMoveEvent(self, event):
        if self._drag_pos is not None and event.buttons() & Qt.MouseButton.LeftButton:
            self.move(event.globalPosition().toPoint() - self._drag_pos)
        super().mouseMoveEvent(event)

    def mouseReleaseEvent(self, event):
        self._drag_pos = None
        super().mouseReleaseEvent(event)


def orbit_message(parent, title, message, kind="info", details=None,
                  headline="", primary_text="OK", secondary_text=None,
                  danger=False):
    """Show the styled Orbit popup. Returns True if the primary button
    was pressed."""
    dlg = OrbitMessageDialog(parent, title, message, kind=kind,
                             details=details, headline=headline,
                             primary_text=primary_text,
                             secondary_text=secondary_text, danger=danger)
    return dlg.exec() == QDialog.DialogCode.Accepted


def orbit_info(parent, title, message):
    return orbit_message(parent, title, message, kind="info",
                         primary_text="Got it")


def orbit_warning(parent, title, message):
    return orbit_message(parent, title, message, kind="warning",
                         primary_text="Got it")


def orbit_question(parent, title, message, yes_text=None):
    text = f"{title} {message}".lower()
    is_logout = "log out" in text or "logout" in text
    danger = is_logout or any(w in text for w in ("delete", "permanently", "remove", "empty"))
    if yes_text is None:
        yes_text = "Yes, Log Out" if is_logout else ("Yes, Delete" if danger else "Yes")
    return orbit_message(parent, title, message,
                         kind="logout" if is_logout else ("danger" if danger else "question"),
                         primary_text=yes_text, secondary_text="Cancel",
                         danger=danger)


def styled_dialog(parent, title, subtitle="", width=470):
    """Small form dialog with the same demo styling: gradient header,
    soft body, styled footer. Returns (dialog, body_layout, footer_layout)."""
    t = _orbit_theme(parent)
    dlg = QDialog(parent); dlg.setWindowTitle(f"{title} - Orbit Browser")
    dlg.setModal(True); dlg.setFixedWidth(width)
    dlg.setStyleSheet(
        f"QDialog {{ background: qlineargradient(x1:0, y1:0, x2:0, y2:1,"
        f" stop:0 {t['bg']}, stop:1 {t['soft']}); }}")
    root = QVBoxLayout(dlg); root.setContentsMargins(0, 0, 0, 0); root.setSpacing(0)
    head = QFrame()
    head.setStyleSheet(
        "QFrame { background: qlineargradient(x1:0, y1:0, x2:1, y2:1,"
        f" stop:0 {t['sidebar']}, stop:0.55 {t['primary']}, stop:1 {t['primary2']});"
        " border: none; }")
    hl = QVBoxLayout(head); hl.setContentsMargins(24, 18, 24, 18); hl.setSpacing(3)
    small = QLabel("ORBIT BROWSER")
    small.setStyleSheet("color: rgba(255,255,255,190); font-size: 10px;"
                        " font-weight: 800; letter-spacing: 2px; background: transparent;")
    hl.addWidget(small)
    big = QLabel(title); big.setWordWrap(True)
    big.setStyleSheet("color: white; font-size: 21px; font-weight: 800; background: transparent;")
    hl.addWidget(big)
    if subtitle:
        sub = QLabel(subtitle); sub.setWordWrap(True)
        sub.setStyleSheet("color: rgba(255,255,255,215); font-size: 13px;"
                          " font-weight: 600; background: transparent;")
        hl.addWidget(sub)
    root.addWidget(head)
    body = QVBoxLayout(); body.setContentsMargins(24, 20, 24, 8); body.setSpacing(12)
    root.addLayout(body)
    foot = QHBoxLayout(); foot.setContentsMargins(24, 8, 24, 22); foot.setSpacing(10)
    root.addLayout(foot)
    return dlg, body, foot


def make_table(headers):
    t = QTableWidget(0, len(headers))
    t.setHorizontalHeaderLabels(headers)
    t.verticalHeader().setVisible(False)
    t.setAlternatingRowColors(True)
    t.setSelectionBehavior(QTableWidget.SelectionBehavior.SelectRows)
    t.setEditTriggers(QTableWidget.EditTrigger.NoEditTriggers)
    t.horizontalHeader().setSectionResizeMode(QHeaderView.ResizeMode.Stretch)
    t.setMinimumHeight(320)
    t.verticalHeader().setDefaultSectionSize(54)
    t.horizontalHeader().setMinimumHeight(42)
    return t

def set_cell(t, r, c, text):
    item = QTableWidgetItem(str(text)); item.setTextAlignment(Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft)
    t.setItem(r, c, item)


def rounded_pixmap(pix, size, radius):
    """Centre-crop + round the corners (profile picture avatar)."""
    side = min(pix.width(), pix.height())
    pix = pix.copy((pix.width()-side)//2, (pix.height()-side)//2, side, side)
    pix = pix.scaled(size, size, Qt.AspectRatioMode.KeepAspectRatioByExpanding,
                     Qt.TransformationMode.SmoothTransformation)
    out = QPixmap(size, size); out.fill(Qt.GlobalColor.transparent)
    q = QPainter(out); q.setRenderHint(QPainter.RenderHint.Antialiasing)
    path = QPainterPath(); path.addRoundedRect(QRectF(0, 0, size, size), radius, radius)
    q.setClipPath(path); q.drawPixmap(0, 0, pix); q.end()
    return out

class OrbitCheckBox(QCheckBox):
    """Styled tick box (20px) — compact, clear, no overlap with neighbours."""
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self.setFixedSize(36, 36)
        self.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self._hover = False
    def enterEvent(self, e):
        self._hover = True; self.update(); super().enterEvent(e)
    def leaveEvent(self, e):
        self._hover = False; self.update(); super().leaveEvent(e)
    def paintEvent(self, event):
        t = _CURRENT_THEME
        q = QPainter(self); q.setRenderHint(QPainter.RenderHint.Antialiasing)
        box = QRectF((self.width()-22)/2, (self.height()-22)/2, 22, 22)
        if self.isChecked():
            grad = QLinearGradient(box.topLeft(), box.bottomRight())
            grad.setColorAt(0, QColor(t.get("primary") or tc("primary")))
            grad.setColorAt(1, QColor(t.get("primary2") or tc("primary2")))
            q.setBrush(QBrush(grad)); q.setPen(QPen(QColor(t.get("primary") or tc("primary")), 2))
            q.drawRoundedRect(box, 6, 6)
            pen = QPen(QColor("#ffffff")); pen.setWidthF(2.4)
            pen.setCapStyle(Qt.PenCapStyle.RoundCap); pen.setJoinStyle(Qt.PenJoinStyle.RoundJoin)
            q.setPen(pen)
            cx, cy = box.center().x(), box.center().y()
            q.drawLine(QPointF(cx-5, cy+0.3), QPointF(cx-1.5, cy+4))
            q.drawLine(QPointF(cx-1.5, cy+4), QPointF(cx+5.5, cy-4.5))
        else:
            q.setBrush(QBrush(QColor(t.get("soft") or tc("soft") if self._hover else "#ffffff")))
            q.setPen(QPen(QColor(t.get("primary") or tc("primary")), 2.4 if self._hover else 2.0))
            q.drawRoundedRect(box, 6, 6)
        q.end()

class OrbitToggle(QCheckBox):
    """ON/OFF pill switch: ON = theme gradient + knob right, OFF = grey + knob left.
    Whole pill + label is clickable; every click flips it."""
    def __init__(self, text="", parent=None):
        super().__init__(text, parent)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self.setMinimumHeight(40)
        self.setFocusPolicy(Qt.FocusPolicy.NoFocus)
    def sizeHint(self):
        fm = QFontMetrics(QFont("Segoe UI", 10, QFont.Weight.DemiBold))
        return QSize(72 + fm.horizontalAdvance(self.text()) + 14, 40)
    def paintEvent(self, event):
        t = _CURRENT_THEME
        q = QPainter(self); q.setRenderHint(QPainter.RenderHint.Antialiasing)
        pill = QRectF(1, (self.height()-32)/2, 62, 32)
        if self.isChecked():
            grad = QLinearGradient(pill.topLeft(), pill.bottomRight())
            grad.setColorAt(0, QColor(t.get("primary") or tc("primary")))
            grad.setColorAt(1, QColor(t.get("primary2") or tc("primary2")))
            q.setBrush(QBrush(grad)); q.setPen(Qt.PenStyle.NoPen)
            q.drawRoundedRect(pill, 16, 16)
            q.setPen(QColor("#ffffff"))
            f = QFont("Segoe UI", 9, QFont.Weight.Bold); q.setFont(f)
            q.drawText(QRectF(pill.left()+8, pill.top(), 30, 32),
                       Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft, "ON")
            q.setBrush(QBrush(QColor("#ffffff"))); q.setPen(Qt.PenStyle.NoPen)
            q.drawEllipse(QRectF(pill.right()-28, pill.top()+4, 24, 24))
        else:
            q.setBrush(QBrush(QColor("#cbd5e1"))); q.setPen(Qt.PenStyle.NoPen)
            q.drawRoundedRect(pill, 16, 16)
            q.setPen(QColor("#475569"))
            f = QFont("Segoe UI", 9, QFont.Weight.Bold); q.setFont(f)
            q.drawText(QRectF(pill.right()-34, pill.top(), 30, 32),
                       Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignRight, "OFF")
            q.setBrush(QBrush(QColor("#ffffff"))); q.setPen(Qt.PenStyle.NoPen)
            q.drawEllipse(QRectF(pill.left()+4, pill.top()+4, 24, 24))
        q.setPen(QColor(t.get("text", "#1f2430")))
        q.setFont(QFont("Segoe UI", 10, QFont.Weight.DemiBold))
        q.drawText(QRectF(74, 0, max(0, self.width()-74), self.height()),
                   Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft, self.text())
        q.end()

class OrbitComboBox(QComboBox):
    """Demo-style dropdown: rounded card popup, soft shadow, hover, check on selected.

    Replaces the native Windows popup (which felt cheap) everywhere in the app.
    Keeps the full QComboBox API: addItems/currentText/setCurrentText/signals.
    """
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self.setMinimumHeight(44)
        self.setAttribute(Qt.WidgetAttribute.WA_Hover, True)
        self._hover = False
        self.setFocusPolicy(Qt.FocusPolicy.StrongFocus)
        self.setMaxVisibleItems(12)
        self._popup = None
        self._popup_list = None
        self._open = False

    def _colors(self):
        w = self.parent()
        while w is not None:
            theme = getattr(w, "theme", None)
            if isinstance(theme, dict) and theme.get("primary"):
                return dict(theme)
            w = w.parent() if hasattr(w, "parent") else None
        return dict(_CURRENT_THEME)

    def enterEvent(self, event):
        self._hover = True; self.update(); super().enterEvent(event)

    def leaveEvent(self, event):
        self._hover = False; self.update(); super().leaveEvent(event)

    def paintEvent(self, event):
        # Fully hand-drawn demo-style dropdown button: soft gradient field,
        # violet border on hover/open, gradient chevron pill on the right.
        # (No native/basic combo look anywhere.)
        t = self._colors()
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        rect = QRectF(1, 1, self.width() - 2, self.height() - 2)
        active = self._open or self.hasFocus()
        bg = QLinearGradient(0, 0, 0, self.height())
        if active:
            bg.setColorAt(0, QColor("#ffffff")); bg.setColorAt(1, QColor(t["soft"]))
        elif self._hover:
            bg.setColorAt(0, QColor("#ffffff")); bg.setColorAt(1, QColor(t["chip"]))
        else:
            bg.setColorAt(0, QColor("#ffffff")); bg.setColorAt(1, QColor(t["soft"]))
        painter.setBrush(QBrush(bg))
        border = QPen(QColor(t["primary"] if (active or self._hover) else t["line"]))
        border.setWidthF(2.0 if active else 1.2)
        painter.setPen(border)
        painter.drawRoundedRect(rect, 13, 13)
        # selected value text
        text = self.currentText() if self.currentText() else "No Tag"
        font = QFont("Segoe UI", 10); font.setWeight(QFont.Weight.DemiBold)
        painter.setFont(font)
        painter.setPen(QColor(t["text"] if self.isEnabled() else t["muted"]))
        text_rect = QRectF(16, 0, self.width() - 66, self.height())
        elided = QFontMetrics(font).elidedText(text, Qt.TextElideMode.ElideRight, int(text_rect.width()))
        painter.drawText(text_rect, Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft, elided)
        # gradient chevron pill
        pill = QRectF(self.width() - 43, self.height() / 2 - 13, 30, 26)
        grad = QLinearGradient(pill.left(), pill.top(), pill.right(), pill.bottom())
        grad.setColorAt(0, QColor(t["primary"])); grad.setColorAt(1, QColor(t["primary2"]))
        painter.setPen(Qt.PenStyle.NoPen); painter.setBrush(QBrush(grad))
        painter.drawRoundedRect(pill, 13, 13)
        pen = QPen(QColor("#ffffff")); pen.setWidthF(2.2)
        pen.setCapStyle(Qt.PenCapStyle.RoundCap); pen.setJoinStyle(Qt.PenJoinStyle.RoundJoin)
        painter.setPen(pen)
        cx = pill.center().x(); cy = pill.center().y()
        if self._open:
            painter.drawLine(QPoint(int(cx - 5), int(cy + 3)), QPoint(int(cx), int(cy - 3)))
            painter.drawLine(QPoint(int(cx), int(cy - 3)), QPoint(int(cx + 5), int(cy + 3)))
        else:
            painter.drawLine(QPoint(int(cx - 5), int(cy - 3)), QPoint(int(cx), int(cy + 3)))
            painter.drawLine(QPoint(int(cx), int(cy + 3)), QPoint(int(cx + 5), int(cy - 3)))
        painter.end()

    def wheelEvent(self, event):
        event.ignore()  # scrolling the page must never change a dropdown by accident

    def keyPressEvent(self, event):
        if event.key() in (Qt.Key.Key_Return, Qt.Key.Key_Enter, Qt.Key.Key_Space) and not self._open:
            self.showPopup(); event.accept(); return
        super().keyPressEvent(event)

    def mousePressEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton:
            if self._open:
                self.hidePopup()
            else:
                self.setFocus(); self.showPopup()
            event.accept(); return
        super().mousePressEvent(event)

    def showPopup(self):
        if self.count() == 0 or self._open:
            return
        t = self._colors()
        # Reuse one popup per dropdown. Creating/deleting a fresh animated
        # popup on every click crashed Qt on Windows (Qt6Core 0xc0000409).
        if self._popup is None:
            popup = QFrame(self, Qt.WindowType.Popup | Qt.WindowType.FramelessWindowHint)
            popup.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
            # No square page-coloured box behind the rounded card.
            popup.setStyleSheet("background: transparent; border: none;")
            outer = QVBoxLayout(popup); outer.setContentsMargins(14, 14, 14, 14)
            card = QFrame(); card.setObjectName("orbitPopupCard")
            shadow = QGraphicsDropShadowEffect(card)
            shadow.setBlurRadius(30); shadow.setOffset(0, 9)
            _sc = QColor(t["sidebar"]); _sc.setAlpha(72); shadow.setColor(_sc)
            card.setGraphicsEffect(shadow)
            card_lay = QVBoxLayout(card); card_lay.setContentsMargins(7, 7, 7, 7); card_lay.setSpacing(0)
            lst = QListWidget(); lst.setObjectName("orbitPopupList")
            lst.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
            lst.setVerticalScrollMode(QListWidget.ScrollMode.ScrollPerPixel)
            lst.itemClicked.connect(self._choose)
            lst.itemActivated.connect(self._choose)
            lst.installEventFilter(self)
            popup.installEventFilter(self)
            card_lay.addWidget(lst)
            outer.addWidget(card)
            self._popup = popup; self._popup_list = lst; self._popup_card = card
        popup = self._popup; lst = self._popup_list; card = self._popup_card
        card.setStyleSheet(
            f"#orbitPopupCard {{ background: white; border: 1px solid {t['line']}; border-radius: 14px; }}")
        lst.setStyleSheet(f"""
            QListWidget#orbitPopupList {{ background: transparent; border: none; outline: none;
                font-family: 'Segoe UI', Arial; font-size: 14px; color: {t['text']}; }}
            QListWidget#orbitPopupList::item {{ border-radius: 11px; padding: 10px 14px; margin: 2px 0; font-weight: 600; }}
            QListWidget#orbitPopupList::item:hover {{ background: {t['soft']}; color: {t['primary']}; }}
            QListWidget#orbitPopupList::item:selected {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:0, stop:0 {t['primary']}, stop:0.75 {t['primary']}, stop:1 {t['primary2']}); color: white; font-weight: 800; }}
            QScrollBar:vertical {{ background: transparent; width: 8px; margin: 4px 0; }}
            QScrollBar::handle:vertical {{ background: {t['line']}; border-radius: 4px; min-height: 30px; }}
            QScrollBar::handle:vertical:hover {{ background: {t['primary']}; }}
            QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical {{ height: 0; }}
            QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical {{ background: transparent; }}
        """)
        # Short lists fit fully: no stray scrollbar block on the side.
        lst.setVerticalScrollBarPolicy(
            Qt.ScrollBarPolicy.ScrollBarAlwaysOff if self.count() <= 10
            else Qt.ScrollBarPolicy.ScrollBarAsNeeded)
        lst.clear()
        for i in range(self.count()):
            text = self.itemText(i)
            label = text if text else "No Tag"
            mark = "\u2713  " if i == self.currentIndex() else "     "
            item = QListWidgetItem(mark + label)
            item.setSizeHint(QSize(0, 40))
            lst.addItem(item)
        lst.setCurrentRow(max(0, self.currentIndex()))
        rows = min(self.count(), 10)
        width = max(self.width(), 238)
        height = rows * 41 + 12
        popup.resize(width + 28, height + 28)
        pos = self.mapToGlobal(QPoint(0, self.height() + 6))
        screen = self.screen().availableGeometry() if self.screen() else None
        if screen is not None:
            pos.setX(max(screen.left() + 4, min(pos.x(), screen.right() - width - 4)))
            if pos.y() + height > screen.bottom():
                pos.setY(self.mapToGlobal(QPoint(0, 0)).y() - height - 6)
        popup.move(pos.x() - 14, pos.y() - 14)
        self._open = True; self.update()
        popup.show(); popup.raise_(); lst.setFocus()
        if lst.currentItem() is not None:
            lst.scrollToItem(lst.currentItem(), QListWidget.ScrollHint.PositionAtCenter)

    def _choose(self, item):
        row = self._popup_list.row(item) if self._popup_list is not None else -1
        self.hidePopup()
        if row >= 0:
            self.setCurrentIndex(row)
        self.setFocus()

    def hidePopup(self):
        if self._popup is not None and self._popup.isVisible():
            self._popup.hide()
        if self._open:
            self._open = False; self.update()

    def eventFilter(self, obj, event):
        if obj is self._popup and event.type() in (QEvent.Type.Close, QEvent.Type.Hide):
            if self._open:
                self._open = False; self.update()
        if event.type() == QEvent.Type.KeyPress and event.key() == Qt.Key.Key_Escape:
            self.hidePopup(); self.setFocus(); return True
        return super().eventFilter(obj, event)



class OrbitSpinBox(QSpinBox):
    """Number input with clear painted up/down chevrons in the theme
    colour (the native arrows were invisible, leaving an empty block).
    Text selection uses the theme colour via the app stylesheet."""
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setMouseTracking(True)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self._zone = None
    def _zone_at(self, pos):
        if pos.x() < self.width() - 32:
            return None
        return "up" if pos.y() < self.height() / 2 else "down"
    def mouseMoveEvent(self, event):
        zone = self._zone_at(event.position().toPoint())
        if zone != self._zone:
            self._zone = zone; self.update()
        self.setCursor(Qt.CursorShape.PointingHandCursor if zone
                       else Qt.CursorShape.IBeamCursor)
        super().mouseMoveEvent(event)
    def leaveEvent(self, event):
        self._zone = None; self.update(); super().leaveEvent(event)
    def paintEvent(self, event):
        super().paintEvent(event)
        t = _CURRENT_THEME
        q = QPainter(self); q.setRenderHint(QPainter.RenderHint.Antialiasing)
        w, h = self.width(), self.height()
        # divider between the number and the stepper column
        q.setPen(QPen(QColor(t.get("line") or tc("line")), 1))
        q.drawLine(w - 32, 7, w - 32, h - 7)
        cx = w - 16
        for zone, cy, up in (("up", h * 0.27, True), ("down", h * 0.73, False)):
            hover = self._zone == zone and self.isEnabled()
            if hover:
                q.setPen(Qt.PenStyle.NoPen)
                q.setBrush(QBrush(QColor(t.get("primary") or tc("primary"))))
                top = 2 if up else h / 2
                q.drawRoundedRect(QRectF(w - 30, top, 28, h / 2 - 2), 8, 8)
            pen = QPen(QColor("#ffffff" if hover else (t.get("primary") or tc("primary"))))
            pen.setWidthF(2.3); pen.setCapStyle(Qt.PenCapStyle.RoundCap)
            pen.setJoinStyle(Qt.PenJoinStyle.RoundJoin)
            q.setPen(pen); q.setBrush(Qt.BrushStyle.NoBrush)
            dy = -3 if up else 3
            q.drawLine(QPointF(cx - 5.5, cy - dy), QPointF(cx, cy + dy))
            q.drawLine(QPointF(cx, cy + dy), QPointF(cx + 5.5, cy - dy))
        q.end()

def auto_fingerprint(device="PC"):
    """A full fingerprint generated automatically — user chooses nothing.
    Mobile = Android phone fingerprint (UA, resolution, hardware)."""
    if str(device).lower() == "mobile":
        return {
            "mode": "auto", "device": "Mobile", "os": "Android",
            "browser": "Chrome 159", "kernel": "Automatic Matching (159)",
            "language": "Based on IP", "timezone": "Based on IP",
            "geolocation": "Ask",
            "resolution": random.choice(["1080x2400", "1080x2400", "1080x2340", "1440x3120"]),
            "font": "Real", "canvas": "Noise", "webgl_image": "Noise",
            "webgl_metadata": "Custom", "audio": "Noise", "media": "Noise",
            "dnt": "Default", "port_scan": "Enable", "hw_accel": "Default",
            "ua": ("Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36"),
            "cpu": random.choice([8, 8, 6]),
            "memory": random.choice([8, 8, 12]),
            "gpu": "Adreno (TM) 740", "gpu_vendor": "Qualcomm",
            "device_name": "SM-S918B",
            "mac": ":".join(f"{random.randint(0,255):02X}" for _ in range(6)),
        }
    return {
        "mode": "auto", "device": "PC", "os": random.choice(["Windows 11", "Windows 10"]),
        "browser": "Chrome 159", "kernel": "Automatic Matching (159)",
        "language": "Based on IP", "timezone": "Based on IP",
        "geolocation": "Ask",
        "resolution": random.choice(["1920x1080", "1920x1080", "1366x768", "1536x864", "1600x900", "2560x1440"]),
        "font": "Real", "canvas": "Noise", "webgl_image": "Noise",
        "webgl_metadata": "Custom", "audio": "Noise", "media": "Noise",
        "dnt": "Default", "port_scan": "Enable", "hw_accel": "Default",
        "ua": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.0.0 Safari/537.36",
        "cpu": random.choice([4, 6, 8, 8, 12, 16]),
        "memory": random.choice([8, 8, 16, 32]),
        "device_name": "DESKTOP-" + "".join(random.choices(string.ascii_uppercase + string.digits, k=7)),
        "mac": ":".join(f"{random.randint(0,255):02X}" for _ in range(6)),
    }



def proxy_auth_extension_dir(proxy, profile_id):
    """Meta Orbit proxy route: direct --proxy-server plus a tiny MV3
    extension that answers only the proxy auth challenge. Credentials
    live only in this local generated file; never logged or shown."""
    username = str((proxy or {}).get("username") or "").strip()
    if not username:
        return None
    try:
        dest = USER_DIR / "proxy-auth" / ("profile-" + "".join(
            ch for ch in str(profile_id or "orbit") if ch.isalnum())[:24])
        dest.mkdir(parents=True, exist_ok=True)
        manifest = {
            "manifest_version": 3, "name": "Orbit Proxy Auth",
            "version": "1.0.0",
            "description": "Fills saved proxy credentials automatically.",
            "permissions": ["webRequest", "webRequestAuthProvider", "alarms"],
            "host_permissions": ["<all_urls>"],
            "background": {"service_worker": "background.js"},
        }
        creds = json.dumps({"username": username,
                            "password": str(proxy.get("password") or "")})
        background = (
            "const CREDS = " + creds + ";\n"
            "chrome.webRequest.onAuthRequired.addListener(\n"
            "  (details, asyncCallback) => {\n"
            "    if (!details.isProxy) { asyncCallback({}); return; }\n"
            "    asyncCallback({ authCredentials: CREDS });\n"
            "  }, { urls: [\"<all_urls>\"] }, [\"asyncBlocking\"]);\n"
            "chrome.alarms.create(\"proxy-auth-keepalive\", { periodInMinutes: 1 });\n"
            "chrome.alarms.onAlarm.addListener(() => {});\n")
        for name, text in (("manifest.json", json.dumps(manifest, indent=2) + "\n"),
                           ("background.js", background)):
            path = dest / name
            if not (path.is_file() and path.read_text(encoding="utf-8") == text):
                tmp = path.with_name(path.name + ".orbit-new")
                tmp.write_text(text, encoding="utf-8")
                os.replace(tmp, path)
        return str(dest.resolve())
    except Exception:
        return None

class LocalProxyForwarder:
    """Local 127.0.0.1 proxy that adds the real proxy login itself.

    Chromium ignores credentials in --proxy-server and would pop up a
    username/password dialog for every profile. Pointing the browser at
    this local forwarder means the upstream proxy login is applied
    automatically and the user never sees that dialog. Credentials stay
    in memory only; nothing is written to disk.
    """

    def __init__(self, detail):
        self.type = str(detail.get("type") or "HTTP").upper()
        self.host = str(detail.get("host") or "").strip()
        self.port = int(detail.get("port") or 0)
        self.username = str(detail.get("username") or "")
        self.password = str(detail.get("password") or "")
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(64)
        self.local_port = self.server.getsockname()[1]
        self._stopped = False
        threading.Thread(target=self._accept_loop, daemon=True).start()

    def stop(self):
        self._stopped = True
        try:
            self.server.close()
        except OSError:
            pass

    def _accept_loop(self):
        while not self._stopped:
            try:
                client, _ = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(client,),
                             daemon=True).start()

    def _auth_header(self):
        if not self.username:
            return b""
        token = base64.b64encode(
            f"{self.username}:{self.password}".encode()).decode()
        return f"Proxy-Authorization: Basic {token}\r\n".encode()

    def _connect_upstream(self, target_host, target_port):
        """Return a socket already tunnelled to the target via upstream."""
        upstream = socket.create_connection((self.host, self.port), timeout=25)
        upstream.settimeout(25)
        if self.type == "SOCKS5":
            methods = b"\x00\x02" if self.username else b"\x00"
            upstream.sendall(b"\x05" + bytes([len(methods)]) + methods)
            reply = upstream.recv(2)
            if len(reply) != 2 or reply[0] != 5:
                raise OSError("SOCKS5 proxy did not respond")
            if reply[1] == 2:
                u = self.username.encode(); p = self.password.encode()
                upstream.sendall(b"\x01" + bytes([len(u)]) + u +
                                 bytes([len(p)]) + p)
                if upstream.recv(2)[1:] != b"\x00":
                    raise OSError("proxy login rejected")
            th = target_host.encode()
            upstream.sendall(b"\x05\x01\x00\x03" + bytes([len(th)]) + th +
                             int(target_port).to_bytes(2, "big"))
            head = upstream.recv(4)
            if len(head) != 4 or head[1] != 0:
                raise OSError("SOCKS5 proxy could not connect")
            atyp = head[3]
            if atyp == 1:
                upstream.recv(4)
            elif atyp == 3:
                upstream.recv(upstream.recv(1)[0])
            elif atyp == 4:
                upstream.recv(16)
            upstream.recv(2)
            return upstream
        # HTTP/HTTPS upstream: CONNECT tunnel with login.
        upstream.sendall(
            f"CONNECT {target_host}:{target_port} HTTP/1.1\r\n"
            f"Host: {target_host}:{target_port}\r\n".encode()
            + self._auth_header() + b"Proxy-Connection: keep-alive\r\n\r\n")
        response = b""
        while b"\r\n\r\n" not in response:
            chunk = upstream.recv(4096)
            if not chunk:
                break
            response += chunk
        status = response.split(b" ", 2)[1:2]
        if status != [b"200"]:
            raise OSError("proxy CONNECT failed: " +
                          response.split(b"\r\n", 1)[0].decode("utf-8", "replace"))
        return upstream

    @staticmethod
    def _relay(a, b):
        sockets = [a, b]
        while True:
            try:
                readable, _, _ = select.select(sockets, [], [], 60)
            except (OSError, ValueError):
                return
            if not readable:
                return
            for src in readable:
                try:
                    data = src.recv(65536)
                except OSError:
                    return
                if not data:
                    return
                dst = b if src is a else a
                try:
                    dst.sendall(data)
                except OSError:
                    return

    def _handle(self, client):
        upstream = None
        try:
            client.settimeout(25)
            request = b""
            while b"\r\n\r\n" not in request and len(request) < 65536:
                chunk = client.recv(4096)
                if not chunk:
                    return
                request += chunk
            head, _, rest = request.partition(b"\r\n\r\n")
            lines = head.split(b"\r\n")
            parts = lines[0].decode("utf-8", "replace").split(" ")
            if len(parts) < 2:
                return
            method, target = parts[0].upper(), parts[1]
            if method == "CONNECT":
                host, _, port = target.rpartition(":")
                upstream = self._connect_upstream(host, int(port or 443))
                client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                if rest:
                    upstream.sendall(rest)
                self._relay(client, upstream)
                return
            # Plain HTTP: target is an absolute URL.
            parsed = urllib.parse.urlparse(target)
            host = parsed.hostname or ""
            port = parsed.port or 80
            if self.type == "SOCKS5":
                upstream = self._connect_upstream(host, port)
                path = parsed.path or "/"
                if parsed.query:
                    path += "?" + parsed.query
                lines[0] = f"{method} {path} HTTP/1.1".encode()
                upstream.sendall(b"\r\n".join(lines) + b"\r\n\r\n" + rest)
            else:
                upstream = socket.create_connection((self.host, self.port),
                                                    timeout=25)
                upstream.settimeout(25)
                kept = [ln for ln in lines[1:]
                        if not ln.lower().startswith(b"proxy-authorization:")]
                upstream.sendall(lines[0] + b"\r\n" + self._auth_header() +
                                 b"\r\n".join(kept) + b"\r\n\r\n" + rest)
            self._relay(client, upstream)
        except Exception:
            try:
                client.sendall(b"HTTP/1.1 502 Bad Gateway\r\n"
                               b"Content-Length: 0\r\n\r\n")
            except OSError:
                pass
        finally:
            for s in (client, upstream):
                if s is not None:
                    try:
                        s.close()
                    except OSError:
                        pass



_COUNTRY_GEO = {
    "jp": ("Asia/Tokyo", "ja-JP"), "pk": ("Asia/Karachi", "en-PK"),
    "us": ("America/New_York", "en-US"), "gb": ("Europe/London", "en-GB"),
    "ph": ("Asia/Manila", "en-PH"), "in": ("Asia/Kolkata", "en-IN"),
    "ae": ("Asia/Dubai", "en-AE"), "sa": ("Asia/Riyadh", "ar-SA"),
    "de": ("Europe/Berlin", "de-DE"), "fr": ("Europe/Paris", "fr-FR"),
    "ca": ("America/Toronto", "en-CA"), "au": ("Australia/Sydney", "en-AU"),
    "sg": ("Asia/Singapore", "en-SG"), "my": ("Asia/Kuala_Lumpur", "en-MY"),
    "id": ("Asia/Jakarta", "id-ID"), "th": ("Asia/Bangkok", "th-TH"),
    "vn": ("Asia/Ho_Chi_Minh", "vi-VN"), "kr": ("Asia/Seoul", "ko-KR"),
    "cn": ("Asia/Shanghai", "zh-CN"), "br": ("America/Sao_Paulo", "pt-BR"),
    "eg": ("Africa/Cairo", "ar-EG"), "tr": ("Europe/Istanbul", "tr-TR"),
    "nl": ("Europe/Amsterdam", "nl-NL"), "es": ("Europe/Madrid", "es-ES"),
    "it": ("Europe/Rome", "it-IT"),
}

def resolve_geo(fp, proxy):
    """Turn 'Based on IP' into a real timezone/locale.

    The proxy username country code (e.g. __cr.jp) decides when a proxy
    is used; without a proxy the local Pakistan geo is used. The literal
    text 'Based on IP' must never reach the engine flags.
    """
    tz = str(fp.get("timezone") or "").strip()
    loc = str(fp.get("language") or "").strip()
    code = ""
    if isinstance(proxy, dict):
        user = str(proxy.get("username") or "").lower()
        for marker in ("__cr.", "-country-", "cr."):
            if marker in user:
                code = user.split(marker, 1)[1][:2]
                break
    geo_tz, geo_loc = _COUNTRY_GEO.get(code, ("Asia/Karachi", "en-PK"))
    if tz in ("", "Based on IP"):
        tz = geo_tz
    if loc in ("", "Based on IP"):
        loc = geo_loc
    return tz, loc

_DIRECT_GEO_CACHE = {}
def direct_geo():
    """Real public IP + lat/lon without a proxy (cached per app run),
    so geolocation/WebRTC-IP fingerprint flags match the actual IP.
    Returns None on any failure; profile opening never blocks on it."""
    if _DIRECT_GEO_CACHE.get("geo"):
        return _DIRECT_GEO_CACHE["geo"]
    try:
        url = ("http://ip-api.com/json/?fields="
               "status,country,countryCode,city,lat,lon,query,timezone")
        req = urllib.request.Request(url, headers={"User-Agent": "OrbitBrowser/1.0"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
        if data.get("status") == "success" and data.get("query"):
            geo = {"ip": data.get("query", ""), "lat": data.get("lat"),
                   "lon": data.get("lon"), "city": data.get("city", ""),
                   "country": data.get("country", ""),
                   "country_code": data.get("countryCode", ""),
                   "timezone": data.get("timezone", "")}
            _DIRECT_GEO_CACHE["geo"] = geo
            return geo
    except Exception:
        pass
    return None

def sticky_proxy_detail(proxy, profile_id, nonce=""):
    """Meta Orbit setting: rotating gateways get a per-profile sticky
    session, so the exit IP/timezone stay the same for the whole session
    instead of changing on every request (that mismatch is what
    PixelScan reports as proxy/masking detected)."""
    detail = dict(proxy or {})
    host = str(detail.get("host") or "").lower()
    uname = str(detail.get("username") or "").strip()
    if not uname:
        return detail
    sess = "".join(ch for ch in str(profile_id or "orbit") if ch.isalnum())[:18] or "orbit"
    if "dataimpulse" in host and "sessid" not in uname.lower():
        detail["username"] = f"{uname};sessid.orbit{sess}{nonce}"
    elif "iproyal" in host and "_session-" not in uname.lower():
        detail["username"] = f"{uname}_session-orbit{sess}{nonce}_lifetime-30m"
    elif ("smartproxy" in host or "decodo" in host) and "session-" not in uname.lower():
        detail["username"] = f"{uname}-session-orbit{sess}{nonce}"
    elif ("superproxy" in host or "brightdata" in host) and "-session-" not in uname.lower():
        detail["username"] = f"{uname}-session-orbit{sess}{nonce}"
    return detail

def prepare_proxy_geo(proxy, profile_id):
    """Sticky session + clean-IP retry + real exit geo, as Meta Orbit does.

    Checks the actual exit IP through the sticky proxy; if that IP is a
    hosting/proxy IP, retries with a new sticky session (r1, r2) looking
    for a clean residential exit. Returns (detail, geo_dict_or_None).
    The password is never returned or logged."""
    detail = sticky_proxy_detail(proxy, profile_id)
    geo = None
    try:
        geo = check_proxy_connection(detail)
    except Exception:
        geo = None
    if geo and geo.get("ok") and (geo.get("proxy") or geo.get("hosting")):
        for nonce in ("r1", "r2"):
            cand = sticky_proxy_detail(proxy, profile_id, nonce)
            try:
                got = check_proxy_connection(cand)
            except Exception:
                got = None
            if got and got.get("ok") and not got.get("proxy") and not got.get("hosting"):
                return cand, got
    return detail, (geo if geo and geo.get("ok") else None)

def apply_profile_prefs(profile_dir, proxy_used, locale="en-US"):
    """Launch prefs: accept_languages matches the geo locale so JS
    languages, Accept-Language and Intl all agree, DNS prefetch off
    when a proxy is used, notification prompts suppressed via prefs."""
    try:
        default_dir = Path(profile_dir) / "Default"
        default_dir.mkdir(parents=True, exist_ok=True)
        prefs_path = default_dir / "Preferences"
        prefs = {}
        if prefs_path.exists():
            try:
                prefs = json.loads(prefs_path.read_text(encoding="utf-8"))
            except Exception:
                prefs = {}
        accept = (f"{locale},{locale.split(chr(45))[0]},en-US,en"
                  if locale != "en-US" else "en-US,en")
        # Both keys: Chromium reads navigator.languages from
        # selected_languages; updating only accept_languages left JS
        # language on the previous geo (en-PK) while Intl followed the
        # fingerprint locale (ja) -> PixelScan masking (2026-12-23).
        prefs.setdefault("intl", {})["accept_languages"] = accept
        prefs["intl"]["selected_languages"] = accept
        prefs.setdefault("profile", {}).setdefault(
            "default_content_setting_values", {})["notifications"] = 2
        if proxy_used:
            prefs.setdefault("dns_prefetching", {})["enabled"] = False
            prefs.setdefault("net", {})["network_prediction_options"] = 2
        tmp = prefs_path.with_suffix(".orbit-new")
        tmp.write_text(json.dumps(prefs), encoding="utf-8")
        os.replace(tmp, prefs_path)
    except Exception:
        pass

def check_proxy_connection(detail):
    """Really connect through the proxy and return the exit IP location.

    The password is only used for the connection; it is never returned,
    logged, or shown in the result.
    """
    ptype = str(detail.get("type") or "").strip()
    host = str(detail.get("host") or "").strip()
    port_text = str(detail.get("port") or "").strip()
    username = str(detail.get("username") or "")
    password = str(detail.get("password") or "")
    if ptype in ("", "No proxy"):
        return {"ok": False, "error": "Select a proxy type first (HTTP or SOCKS5)."}
    if ptype == "SSH":
        return {"ok": False, "error": "SSH proxy checking is not supported yet. Use HTTP or SOCKS5."}
    if not host or not port_text:
        return {"ok": False, "error": "Enter the proxy host and port first."}
    try:
        port = int(port_text)
        if not 1 <= port <= 65535:
            raise ValueError
    except ValueError:
        return {"ok": False, "error": "Port must be a number between 1 and 65535."}

    url = ("http://ip-api.com/json/?fields="
           "status,message,country,countryCode,regionName,city,lat,lon,isp,query,timezone,proxy,hosting")
    started = time.time()
    try:
        if ptype.upper() == "SOCKS5":
            raw = _socks5_http_get(host, port, username, password,
                                   "ip-api.com", 80,
                                   "/json/?fields=status,message,country,countryCode,regionName,city,lat,lon,isp,query,timezone,proxy,hosting")
            data = json.loads(raw.decode("utf-8", "replace"))
        else:
            auth = ""
            if username:
                auth = (urllib.parse.quote(username, safe="") + ":" +
                        urllib.parse.quote(password, safe="") + "@")
            proxy_url = f"http://{auth}{host}:{port}"
            opener = urllib.request.build_opener(
                urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))
            req = urllib.request.Request(url, headers={"User-Agent": "OrbitBrowser/1.0"})
            with opener.open(req, timeout=25) as resp:
                data = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        if e.code == 407:
            return {"ok": False, "error": "Proxy username or password was rejected (407)."}
        return {"ok": False, "error": f"Proxy check failed (HTTP {e.code})."}
    except Exception as e:
        msg = str(e) or e.__class__.__name__
        if "407" in msg:
            msg = "Proxy username or password was rejected (407)."
        return {"ok": False, "error": f"Proxy check failed: {msg}"}
    if data.get("status") != "success":
        return {"ok": False,
                "error": "Proxy connected, but location check failed: " +
                         str(data.get("message") or "unknown error")}
    return {"ok": True, "ip": data.get("query", ""), "country": data.get("country", ""),
            "country_code": data.get("countryCode", ""),
            "region": data.get("regionName", ""), "city": data.get("city", ""),
            "isp": data.get("isp", ""), "timezone": data.get("timezone", ""),
            "proxy": bool(data.get("proxy")), "hosting": bool(data.get("hosting")),
            "lat": data.get("lat"), "lon": data.get("lon"),
            "seconds": round(time.time() - started, 1)}


def _socks5_http_get(host, port, username, password, target_host, target_port, path):
    """Minimal SOCKS5 client for the proxy check (no extra packages)."""
    with socket.create_connection((host, port), timeout=25) as s:
        s.settimeout(25)
        methods = b"\x00\x02" if username else b"\x00"
        s.sendall(b"\x05" + bytes([len(methods)]) + methods)
        reply = s.recv(2)
        if len(reply) != 2 or reply[0] != 5:
            raise OSError("SOCKS5 proxy did not respond correctly")
        if reply[1] == 2:
            u = username.encode(); p = password.encode()
            s.sendall(b"\x01" + bytes([len(u)]) + u + bytes([len(p)]) + p)
            auth = s.recv(2)
            if len(auth) != 2 or auth[1] != 0:
                raise OSError("Proxy username or password was rejected")
        elif reply[1] != 0:
            raise OSError("SOCKS5 proxy refused the connection")
        th = target_host.encode()
        s.sendall(b"\x05\x01\x00\x03" + bytes([len(th)]) + th +
                  target_port.to_bytes(2, "big"))
        head = s.recv(4)
        if len(head) != 4 or head[1] != 0:
            raise OSError("SOCKS5 proxy could not reach the check server")
        atyp = head[3]
        if atyp == 1:
            s.recv(4)
        elif atyp == 3:
            s.recv(s.recv(1)[0])
        elif atyp == 4:
            s.recv(16)
        s.recv(2)
        s.sendall(f"GET {path} HTTP/1.0\r\nHost: {target_host}\r\n"
                  "User-Agent: OrbitBrowser/1.0\r\nConnection: close\r\n\r\n".encode())
        chunks = []
        while True:
            chunk = s.recv(8192)
            if not chunk:
                break
            chunks.append(chunk)
    body = b"".join(chunks).split(b"\r\n\r\n", 1)[-1]
    return body


class CreateProfileDialog(QDialog):
    def __init__(self, parent, data, profile=None):
        super().__init__(parent)
        self.data = data; self.profile = profile or {}
        self.setWindowTitle("Profile Settings" if profile else "Create Profile")
        self.resize(800, 630)
        root = QVBoxLayout(self); root.setContentsMargins(22, 18, 22, 18); root.setSpacing(12)
        head = QLabel("Profile Settings" if profile else "Create Profile"); head.setObjectName("pageTitle"); root.addWidget(head)
        if profile:
            sub = QLabel(f'{profile.get("name","")}  ·  Change name, group, fingerprint and proxy, then Save Settings.')
            sub.setObjectName("muted"); sub.setWordWrap(True); root.addWidget(sub)
        # Two clear choices: Quick Create (auto fingerprint, nothing to choose)
        # or Custom Fingerprint (user chooses every setting).
        self.create_mode = "quick"
        mode_row = QHBoxLayout(); mode_row.setSpacing(10)
        self.quick_btn = btn("Quick Create\nAuto fingerprint — no setup needed", hero=True, icon="bolt")
        self.custom_btn = btn("Custom Fingerprint\nChoose every setting yourself", soft=True, icon="fingerprint")
        for b in (self.quick_btn, self.custom_btn):
            b.setMinimumHeight(58); mode_row.addWidget(b, 1)
        self.quick_btn.clicked.connect(lambda: self.set_create_mode("quick"))
        self.custom_btn.clicked.connect(lambda: self.set_create_mode("custom"))
        self.mode_box = QWidget(); self.mode_box.setLayout(mode_row)
        self.mode_box.setVisible(not profile)  # Settings: fingerprint tab is directly editable
        root.addWidget(self.mode_box)
        self.mode_hint = QLabel(""); self.mode_hint.setObjectName("muted"); self.mode_hint.setWordWrap(True)
        self.mode_hint.setVisible(not profile)
        root.addWidget(self.mode_hint)
        self.step_label = QLabel("Step 1 of 3 — Profile details")
        self.step_label.setObjectName("fpSection"); root.addWidget(self.step_label)
        self.step_bar = QProgressBar(); self.step_bar.setRange(0, 100); self.step_bar.setValue(33)
        self.step_bar.setTextVisible(False); self.step_bar.setFixedHeight(8)
        root.addWidget(self.step_bar)
        tabs = QTabWidget(); self.tabs = tabs; root.addWidget(tabs)

        # Platform tab
        self.f = {}
        plat = QWidget(); form = QFormLayout(plat); form.setSpacing(12)
        self.f["platform"] = OrbitComboBox(); self.f["platform"].addItems(["Blank Page", "Facebook", "Google", "Amazon", "eBay", "Twitter", "TikTok", "Instagram"])
        name_row = QWidget(); nr = QHBoxLayout(name_row); nr.setContentsMargins(0,0,0,0)
        self.f["name"] = QLineEdit(self.profile.get("name", ""))
        self.f["name"].setPlaceholderText("Enter profile name")
        dice = btn("Random", soft=True, icon="refresh"); dice.clicked.connect(self.random_name); nr.addWidget(self.f["name"]); nr.addWidget(dice)
        self.f["group"] = OrbitComboBox(); self.f["group"].addItems(data["groups"])
        self.f["tag"] = OrbitComboBox(); self.f["tag"].addItems([""] + data["tags"])
        self.f["username"] = QLineEdit(self.profile.get("username", ""))
        self.f["password"] = QLineEdit(self.profile.get("password", "")); self.f["password"].setEchoMode(QLineEdit.EchoMode.Password)
        self.f["twofa"] = QLineEdit(self.profile.get("twofa", ""))
        self.f["cookie"] = QTextEdit(self.profile.get("cookie", "")); self.f["cookie"].setPlaceholderText("Cookie JSON (optional)"); self.f["cookie"].setMaximumHeight(52)
        self.f["notes"] = QTextEdit(self.profile.get("notes", "")); self.f["notes"].setPlaceholderText("Notes (optional)"); self.f["notes"].setMaximumHeight(46)
        for label, key in [("Platform *", "platform"), ("Profile Name *", None), ("Group", "group"), ("Tag", "tag"),
                           ("Username", "username"), ("Password", "password"), ("2FA Key", "twofa"), ("Cookie", "cookie"), ("Notes", "notes")]:
            form.addRow(label, name_row if key is None else self.f[key])
        if self.profile.get("platform"): self.f["platform"].setCurrentText(self.profile["platform"])
        if self.profile.get("group"): self.f["group"].setCurrentText(self.profile["group"])
        if self.profile.get("tag"): self.f["tag"].setCurrentText(self.profile["tag"])
        plat_scroll = QScrollArea(); plat_scroll.setObjectName("fpScroll")
        plat_scroll.setWidgetResizable(True); plat_scroll.setWidget(plat)
        plat_scroll.setFrameShape(QFrame.Shape.NoFrame)
        tabs.addTab(plat_scroll, "Platform Account")

        # Proxy tab
        proxy = QWidget(); pf = QFormLayout(proxy); pf.setSpacing(12)
        self.p = {}
        self.p["type"] = OrbitComboBox(); self.p["type"].addItems(["No proxy", "HTTP", "HTTPS", "SOCKS5", "SSH"])
        for k, label in [("host", "Host / IP"), ("port", "Port"), ("username", "Proxy Username"), ("password", "Proxy Password")]:
            self.p[k] = QLineEdit(str((self.profile.get("proxy_detail") or {}).get(k, "")))
        self.p["password"].setEchoMode(QLineEdit.EchoMode.Password)
        if self.profile.get("proxy_detail", {}).get("type"): self.p["type"].setCurrentText(self.profile["proxy_detail"]["type"])
        pf.addRow("Proxy Type", self.p["type"])
        for k, label in [("host", "Host / IP"), ("port", "Port"), ("username", "Proxy Username"), ("password", "Proxy Password")]:
            pf.addRow(label, self.p[k])
        self.check_proxy_btn = btn("Check Proxy", soft=True, icon="globe")
        self.check_proxy_btn.clicked.connect(self.check_proxy_clicked)
        pf.addRow("", self.check_proxy_btn)
        self.proxy_check_status = QLabel("")
        self.proxy_check_status.setWordWrap(True)
        pf.addRow("", self.proxy_check_status)
        pf.addRow(QLabel("A proxy added here is automatically saved in Proxy Resources."))
        self.proxy_form = pf
        proxy_scroll = QScrollArea(); proxy_scroll.setObjectName("fpScroll")
        proxy_scroll.setWidgetResizable(True); proxy_scroll.setWidget(proxy)
        proxy_scroll.setFrameShape(QFrame.Shape.NoFrame)
        tabs.addTab(proxy_scroll, "Proxy")

        # Fingerprint tab — grouped demo-style cards, two columns,
        # small bold label above every field (no basic form look).
        self.fp = {}
        combos = {
            "device": ("Device Type", ["PC", "Mobile"]),
            "os": ("Operating System", ["Windows 11", "Windows 10", "macOS", "Android"]),
            "browser": ("Browser", ["Chrome 159", "Chrome 158", "Chrome 151"]),
            "kernel": ("Kernel Version", ["Automatic Matching (159)", "158", "151", "148", "145"]),
            "language": ("Language", ["Based on IP", "en-US", "en-PK", "en-GB"]),
            "timezone": ("Timezone", ["Based on IP", "Asia/Karachi", "America/Los_Angeles", "Europe/London"]),
            "geolocation": ("Geolocation", ["Ask", "Allow", "Block"]),
            "resolution": ("Resolution", ["1920x1080", "2560x1440", "1600x900", "1366x768", "1536x864", "1080x2400", "1080x2340", "1440x3120"]),
            "font": ("Fonts", ["Real", "Custom"]),
            "canvas": ("Canvas", ["Noise", "Real"]),
            "webgl_image": ("WebGL Image", ["Noise", "Real"]),
            "webgl_metadata": ("WebGL Metadata", ["Custom", "Real"]),
            "audio": ("AudioContext", ["Noise", "Real"]),
            "media": ("Media Devices", ["Noise", "Real"]),
            "dnt": ("Do Not Track", ["Default", "Open", "Close"]),
            "port_scan": ("Port Scan Protection", ["Enable", "Disable"]),
            "hw_accel": ("Hardware Acceleration", ["Default", "Open", "Close"]),
        }
        saved_fp = self.profile.get("fingerprint") or {}
        for key, (label, items) in combos.items():
            c = OrbitComboBox(); c.addItems(items)
            if saved_fp.get(key) in items: c.setCurrentText(saved_fp[key])
            self.fp[key] = c
        self.fp["ua"] = QLineEdit(saved_fp.get("ua", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.0.0 Safari/537.36"))
        self.fp["cpu"] = OrbitSpinBox(); self.fp["cpu"].setRange(2, 32); self.fp["cpu"].setValue(int(saved_fp.get("cpu", 8)))
        self.fp["memory"] = OrbitSpinBox(); self.fp["memory"].setRange(2, 64); self.fp["memory"].setValue(int(saved_fp.get("memory", 8)))
        self.fp["device_name"] = QLineEdit(saved_fp.get("device_name", "DESKTOP-ORBIT"))
        self.fp["mac"] = QLineEdit(saved_fp.get("mac", ""))
        self.fp["mac"].setPlaceholderText("Auto generated")

        def fp_field(label, widget):
            box = QWidget(); vb = QVBoxLayout(box)
            vb.setContentsMargins(0, 0, 0, 0); vb.setSpacing(5)
            lab = QLabel(label); lab.setObjectName("fieldLabel"); vb.addWidget(lab)
            vb.addWidget(widget)
            return box

        def fp_card(title, fields):
            card = QFrame(); card.setObjectName("fpCard")
            lay = QVBoxLayout(card); lay.setContentsMargins(16, 13, 16, 15); lay.setSpacing(11)
            head = QLabel(title); head.setObjectName("fpSection"); lay.addWidget(head)
            grid = QGridLayout(); grid.setHorizontalSpacing(14); grid.setVerticalSpacing(11)
            for i, (label, widget, span) in enumerate(fields):
                grid.addWidget(fp_field(label, widget), i // 2, (i % 2) * span if span == 1 else 0, 1, span)
            grid.setColumnStretch(0, 1); grid.setColumnStretch(1, 1)
            lay.addLayout(grid)
            return card

        fpw = QWidget(); fp_root = QVBoxLayout(fpw)
        fp_root.setContentsMargins(14, 14, 14, 14); fp_root.setSpacing(12)
        fp_root.addWidget(fp_card("DEVICE & BROWSER", [
            ("Device Type", self.fp["device"], 1), ("Operating System", self.fp["os"], 1),
            ("Browser", self.fp["browser"], 1), ("Kernel Version", self.fp["kernel"], 1)]))
        fp_root.addWidget(fp_card("LOCALE & DISPLAY", [
            ("Language", self.fp["language"], 1), ("Timezone", self.fp["timezone"], 1),
            ("Geolocation", self.fp["geolocation"], 1), ("Resolution", self.fp["resolution"], 1)]))
        fp_root.addWidget(fp_card("PRIVACY NOISE", [
            ("Fonts", self.fp["font"], 1), ("Canvas", self.fp["canvas"], 1),
            ("WebGL Image", self.fp["webgl_image"], 1), ("WebGL Metadata", self.fp["webgl_metadata"], 1),
            ("AudioContext", self.fp["audio"], 1), ("Media Devices", self.fp["media"], 1),
            ("Do Not Track", self.fp["dnt"], 1), ("Port Scan Protection", self.fp["port_scan"], 1),
            ("Hardware Acceleration", self.fp["hw_accel"], 1)]))
        fp_root.addWidget(fp_card("HARDWARE", [
            ("CPU Cores", self.fp["cpu"], 1), ("Memory (GB)", self.fp["memory"], 1),
            ("Device Name", self.fp["device_name"], 1), ("MAC Address", self.fp["mac"], 1),
            ("User Agent", self.fp["ua"], 2)]))
        reroll = btn("Re-random Fingerprint", hero=True, icon="refresh"); reroll.clicked.connect(self.reroll)
        fp_root.addWidget(reroll)
        fp_root.addStretch()
        scroll = QScrollArea(); scroll.setObjectName("fpScroll")
        scroll.setWidgetResizable(True); scroll.setWidget(fpw)
        scroll.setFrameShape(QFrame.Shape.NoFrame)
        tabs.addTab(scroll, "Fingerprint")

        # Preference tab
        pref = QWidget(); prf = QFormLayout(pref); prf.setSpacing(12)
        self.startup = QLineEdit(self.profile.get("startup", "about:blank"))
        prf.addRow("Startup Page", self.startup)
        self.toggles = {}
        for key, label in [("sync_tabs", "Sync open tabs"), ("sync_bookmarks", "Sync bookmarks"), ("save_passwords", "Save passwords"), ("block_notifications", "Block notifications")]:
            cb = QCheckBox(label); cb.setChecked(bool(self.profile.get(key, key != "block_notifications")))
            self.toggles[key] = cb; prf.addRow("", cb)
        prf.addRow(QLabel("<b>Extensions on this profile</b>"))
        self.ext_checks = {}
        chosen = self.profile.get("extensions")
        for e in data.get("extensions", []):
            cb = QCheckBox(f'{e["name"]}  (v{e.get("version","1.0.0")})' + ("" if e.get("enabled") else " — disabled"))
            cb.setEnabled(bool(e.get("enabled")))
            if chosen is None:
                cb.setChecked(bool(e.get("enabled")) and (e.get("profiles") == "all"))
            else:
                cb.setChecked(e.get("id") in chosen)
            self.ext_checks[e.get("id")] = cb; prf.addRow("", cb)
        prf.addRow(QLabel("Extensions assigned here load in the profile when it opens on the engine."))
        self.proxy_form.addRow(QLabel("<b>Preference</b>"))
        self.proxy_form.addRow(pref)
        # Wizard order: 1 Profile, 2 Fingerprint, 3 Proxy (+Preference)
        tabs.tabBar().moveTab(2, 1)
        tabs.setTabText(0, "1 · Profile")
        tabs.setTabText(2, "3 · Proxy")

        foot = QHBoxLayout()
        self.back_btn = btn("Back", soft=True, icon="back"); self.back_btn.setMinimumWidth(110)
        self.back_btn.setMinimumHeight(44); self.back_btn.clicked.connect(self.back_step)
        self.next_btn = btn("Next", hero=True, icon="next"); self.next_btn.setMinimumWidth(150)
        self.next_btn.clicked.connect(self.next_step)
        cancel = btn("Cancel"); cancel.setMinimumWidth(120); cancel.setMinimumHeight(44); cancel.clicked.connect(self.reject)
        save = btn("Save Profile", hero=True, icon="check"); save.setMinimumWidth(200); save.clicked.connect(self.accept_profile)
        self.save_btn = save
        foot.addWidget(self.back_btn); foot.addStretch()
        foot.addWidget(cancel); foot.addWidget(self.next_btn); foot.addWidget(save)
        root.addLayout(foot)
        QShortcut(QKeySequence("Ctrl+S"), self, activated=self.accept_profile)
        tabs.currentChanged.connect(self._update_wizard)
        self._fp_snapshot = self._fp_values()
        self.set_create_mode("custom" if profile else "quick")
        self._update_wizard()

    def _fp_values(self):
        return {k: (v.currentText() if isinstance(v, QComboBox)
                    else (v.value() if isinstance(v, QSpinBox) else v.text()))
                for k, v in self.fp.items()}

    def _update_wizard(self, index=None):
        idx = self.tabs.currentIndex() if index is None else index
        if self.profile:
            names = ["Profile Settings — Name, group & account",
                     "Profile Settings — Fingerprint (change any setting)",
                     "Profile Settings — Proxy & preference"]
        else:
            names = ["Step 1 of 3 — Profile details",
                     "Step 2 of 3 — Fingerprint" + (" (auto, skipped in Quick Create)"
                         if getattr(self, "create_mode", "quick") == "quick" else " — choose your settings"),
                     "Step 3 of 3 — Proxy & preference"]
        self.step_label.setText(names[idx])
        self.step_bar.setValue((idx + 1) * 100 // 3)
        self.back_btn.setVisible(idx > 0)
        self.next_btn.setVisible(idx < 2)
        # In Profile Settings, Save is available from every tab.
        self.save_btn.setVisible(idx == 2 or bool(self.profile))

    def next_step(self):
        idx = self.tabs.currentIndex()
        if idx == 0 and not self.f["name"].text().strip():
            orbit_warning(self, "Profile Name", "Please enter a profile name first."); return
        nxt = idx + 1
        if nxt == 1 and getattr(self, "create_mode", "quick") == "quick":
            nxt = 2  # Quick Create skips fingerprint choosing (auto)
        self.tabs.setCurrentIndex(min(nxt, 2))

    def back_step(self):
        idx = self.tabs.currentIndex()
        prv = idx - 1
        if prv == 1 and getattr(self, "create_mode", "quick") == "quick":
            prv = 0
        self.tabs.setCurrentIndex(max(prv, 0))

    def set_create_mode(self, mode):
        self.create_mode = mode
        quick = mode == "quick"
        for b, active in ((self.quick_btn, quick), (self.custom_btn, not quick)):
            b.setProperty("primary", active); b.setProperty("hero", active); b.setProperty("soft", not active)
            b.style().unpolish(b); b.style().polish(b); b.update(); refresh_button_icon(b)
        self.tabs.setTabEnabled(1, not quick)
        self.tabs.setTabText(1, "2 · Fingerprint (Auto)" if quick else "2 · Fingerprint")
        if quick and self.tabs.currentIndex() == 1:
            self.tabs.setCurrentIndex(0)
        self.mode_hint.setText(
            "Quick Create: fingerprint settings are applied automatically for this profile. "
            "You do not need to choose anything." if quick else
            "Custom Fingerprint: open the Fingerprint tab and choose every setting yourself.")
        if self.profile:
            self.save_btn.setText("Save Settings"); self.save_btn.setProperty("orbit_icon", "check")
        else:
            self.save_btn.setText("Quick Create" if quick else "Create Profile")
            self.save_btn.setProperty("orbit_icon", "bolt" if quick else "check")
        refresh_button_icon(self.save_btn)
        if hasattr(self, "step_label"):
            self._update_wizard()

    def random_name(self):
        self.f["name"].setText("Profile " + "".join(random.choices(string.digits, k=6)))

    def check_proxy_clicked(self):
        detail = {k: (v.currentText() if isinstance(v, QComboBox) else v.text())
                  for k, v in self.p.items()}
        self.check_proxy_btn.setEnabled(False)
        self.check_proxy_btn.setText("Checking Proxy…")
        self.proxy_check_status.setText("Connecting through the proxy…")
        self.proxy_check_status.setStyleSheet(f"color:{tc('primary')};font-weight:600;")
        holder = {}

        def work():
            holder["result"] = check_proxy_connection(detail)

        threading.Thread(target=work, daemon=True).start()
        timer = QTimer(self)
        self._proxy_check_timer = timer

        def poll():
            if "result" not in holder:
                return
            timer.stop()
            self.check_proxy_btn.setEnabled(True)
            self.check_proxy_btn.setText("Check Proxy")
            r = holder["result"]
            if r.get("ok"):
                place = ", ".join(x for x in [r.get("city"), r.get("region"),
                                              r.get("country")] if x)
                self.proxy_check_status.setText(
                    f"✓ Proxy working — {r.get('ip')} · {place}")
                self.proxy_check_status.setStyleSheet(
                    "color:#15803d;font-weight:700;")
                orbit_message(
                    self, "Check Proxy",
                    "This profile will browse through this proxy.",
                    kind="proxy", headline="Proxy is working",
                    details=[("IP Address", r.get('ip')),
                             ("Location", place),
                             ("ISP", r.get('isp')),
                             ("Response", f"{r.get('seconds')} seconds")],
                    primary_text="Done")
            else:
                self.proxy_check_status.setText("✗ " + str(r.get("error")))
                self.proxy_check_status.setStyleSheet(
                    "color:#dc2626;font-weight:700;")
                orbit_message(self, "Check Proxy", str(r.get("error")),
                              kind="danger", headline="\u2717  Proxy check failed",
                              primary_text="Got it")

        timer.timeout.connect(poll)
        timer.start(200)

    def reroll(self):
        for key in ["resolution", "language", "timezone"]:
            c = self.fp[key]; c.setCurrentIndex(random.randrange(c.count()))
        self.fp["cpu"].setValue(random.choice([4, 6, 8, 12, 16]))
        self.fp["memory"].setValue(random.choice([4, 8, 16, 32]))
        self.fp["device_name"].setText("DESKTOP-" + "".join(random.choices(string.ascii_uppercase + string.digits, k=7)))
        self.fp["mac"].setText(":".join(f"{random.randint(0,255):02X}" for _ in range(6)))
        orbit_message(self, "Fingerprint", "A new fingerprint has been generated for this profile.", kind="success", primary_text="Done")

    def accept_profile(self):
        if not self.f["name"].text().strip():
            orbit_warning(self, "Profile Name", "Please enter a profile name."); return
        self.accept()

    def result_profile(self):
        p = dict(self.profile)
        p.update({
            "id": p.get("id") or uuid.uuid4().hex[:8],
            "name": self.f["name"].text().strip(),
            "platform": self.f["platform"].currentText(),
            "group": self.f["group"].currentText(),
            "tag": self.f["tag"].currentText(),
            "username": self.f["username"].text(), "password": self.f["password"].text(),
            "twofa": self.f["twofa"].text(), "cookie": self.f["cookie"].toPlainText(),
            "notes": self.f["notes"].toPlainText(),
            "proxy_detail": {k: (v.currentText() if isinstance(v, QComboBox) else v.text()) for k, v in self.p.items()},
            "startup": self.startup.text(),
            "created": p.get("created") or now(),
        })
        pd = p["proxy_detail"]
        p["proxy"] = "No proxy" if pd["type"] == "No proxy" else f'{pd["type"]} {pd["host"]}:{pd["port"]}'
        p["proxy_enabled"] = bool(self.profile.get("proxy_enabled", True)) if pd["type"] != "No proxy" else True
        if self.profile and self._fp_values() == getattr(self, "_fp_snapshot", None):
            # Settings opened but fingerprint untouched: keep it exactly
            # (auto / none / custom stays as it was).
            fp = dict(self.profile.get("fingerprint") or {"mode": "none"})
        elif getattr(self, "create_mode", "quick") == "quick" and not self.profile:
            # Quick Create: a full fingerprint is generated automatically,
            # the user chose nothing.
            fp = auto_fingerprint()
        else:
            fp = {"mode": "custom"}
            fp.update(self._fp_values())
        p["fingerprint"] = fp
        p["create_mode"] = getattr(self, "create_mode", "quick")
        for k, cb in self.toggles.items(): p[k] = cb.isChecked()
        p["extensions"] = [eid for eid, cb in self.ext_checks.items() if cb.isChecked()]
        return p


class QuickCreateDialog(QDialog):
    """Quick Create: how many profiles, which group, with/without fingerprint.
    One Create click makes them all; fingerprint is auto-assigned."""
    NEW_GROUP = "+  Create a New Group…"

    def __init__(self, parent, data):
        super().__init__(parent)
        self.data = data
        self.setWindowTitle("Quick Create Profiles")
        self.resize(560, 640)
        self.with_fingerprint = True
        self.device = "PC"
        self._prev_group = "Default Group"
        root = QVBoxLayout(self); root.setContentsMargins(24, 20, 24, 20); root.setSpacing(13)
        head = QLabel("Quick Create Profiles"); head.setObjectName("pageTitle"); root.addWidget(head)
        sub = QLabel("Choose how many profiles to create, PC or Mobile, their group, "
                     "and fingerprint. Everything else is set automatically.")
        sub.setObjectName("muted"); sub.setWordWrap(True); root.addWidget(sub)

        def field(label, widget):
            box = QWidget(); vb = QVBoxLayout(box)
            vb.setContentsMargins(0, 0, 0, 0); vb.setSpacing(5)
            lab = QLabel(label); lab.setObjectName("fieldLabel"); vb.addWidget(lab)
            vb.addWidget(widget); return box

        self.count = OrbitSpinBox(); self.count.setRange(1, 100); self.count.setValue(5)
        self.count.setMinimumHeight(46)
        root.addWidget(field("How many profiles?", self.count))

        # PC / Mobile toggle right under the quantity.
        dev_row = QHBoxLayout(); dev_row.setSpacing(10)
        self.pc_btn = btn("PC Profiles\nDesktop fingerprint", hero=True, icon="profiles")
        self.mobile_btn = btn("Mobile Profiles\nAndroid phone fingerprint", soft=True, icon="mobile")
        for b in (self.pc_btn, self.mobile_btn):
            b.setMinimumHeight(58); dev_row.addWidget(b, 1)
        self.pc_btn.clicked.connect(lambda: self.set_device("PC"))
        self.mobile_btn.clicked.connect(lambda: self.set_device("Mobile"))
        dev_lab = QLabel("Profile type"); dev_lab.setObjectName("fieldLabel")
        root.addWidget(dev_lab)
        root.addLayout(dev_row)

        # Default Group always exists and is selected by default; the last
        # option creates a brand-new group (Facebook / Team / Client are
        # only examples — any name works).
        groups = list(data.get("groups") or [])
        if "Default Group" not in groups:
            groups.insert(0, "Default Group")
            data["groups"] = groups
        self.group = OrbitComboBox()
        self.group.addItems(groups + [self.NEW_GROUP])
        self.group.setCurrentText("Default Group")
        self.group.currentTextChanged.connect(self._group_changed)
        root.addWidget(field("Group for these profiles", self.group))
        group_hint = QLabel("Examples: Facebook, Team, Client — or choose "
                            "\"Create a New Group\" and name your own.")
        group_hint.setObjectName("muted"); group_hint.setWordWrap(True)
        group_hint.setStyleSheet("font-size:12px;background:transparent;")
        root.addWidget(group_hint)

        mode_row = QHBoxLayout(); mode_row.setSpacing(10)
        self.with_btn = btn("With Fingerprint\nAuto assigned to each profile", hero=True, icon="fingerprint")
        self.without_btn = btn("Without Fingerprint\nNo fingerprint settings", soft=True, icon="profiles")
        for b in (self.with_btn, self.without_btn):
            b.setMinimumHeight(58); mode_row.addWidget(b, 1)
        self.with_btn.clicked.connect(lambda: self.set_fingerprint(True))
        self.without_btn.clicked.connect(lambda: self.set_fingerprint(False))
        root.addLayout(mode_row)
        self.hint = QLabel(""); self.hint.setObjectName("muted"); self.hint.setWordWrap(True)
        root.addWidget(self.hint)
        root.addStretch()
        foot = QHBoxLayout()
        cancel = btn("Cancel"); cancel.setMinimumWidth(120); cancel.setMinimumHeight(44)
        cancel.clicked.connect(self.reject)
        create = btn("Create Profiles", hero=True, icon="bolt"); create.setMinimumWidth(172)
        create.clicked.connect(self.accept)
        foot.addStretch(); foot.addWidget(cancel); foot.addWidget(create)
        root.addLayout(foot)
        self.set_fingerprint(True)

    def set_device(self, device):
        self.device = device
        for b, active in ((self.pc_btn, device == "PC"),
                          (self.mobile_btn, device == "Mobile")):
            b.setProperty("primary", active); b.setProperty("hero", active)
            b.setProperty("soft", not active)
            b.style().unpolish(b); b.style().polish(b); b.update()
            refresh_button_icon(b)

    def _group_changed(self, text):
        if text != self.NEW_GROUP:
            self._prev_group = text
            return
        # Styled new-group form; cancel goes back to the previous group.
        dlg, body, foot = styled_dialog(
            self, "Create a New Group",
            "Name your group — for example Facebook, Team or Client.", width=460)
        lab = QLabel("Group name"); lab.setObjectName("fieldLabel"); body.addWidget(lab)
        edit = QLineEdit(); edit.setPlaceholderText("e.g. Facebook Team")
        edit.setMinimumHeight(46); body.addWidget(edit)
        cancel = btn("Cancel"); cancel.setMinimumHeight(46); cancel.setMinimumWidth(120)
        cancel.clicked.connect(dlg.reject)
        save = btn("Create Group", hero=True, icon="plus"); save.setMinimumWidth(180)
        def do():
            name = edit.text().strip()
            if not name:
                orbit_warning(dlg, "Create a New Group", "Please enter a group name.")
                return
            if name not in self.data["groups"]:
                self.data["groups"].append(name)
                save_data(self.data)
            groups = list(self.data["groups"])
            self.group.blockSignals(True)
            self.group.clear(); self.group.addItems(groups + [self.NEW_GROUP])
            self.group.setCurrentText(name)
            self.group.blockSignals(False)
            self._prev_group = name
            dlg.accept()
        save.clicked.connect(do); edit.returnPressed.connect(do)
        foot.addWidget(cancel); foot.addWidget(save, 1)
        edit.setFocus()
        if dlg.exec() != QDialog.DialogCode.Accepted:
            self.group.blockSignals(True)
            self.group.setCurrentText(self._prev_group)
            self.group.blockSignals(False)

    def set_fingerprint(self, with_fp):
        self.with_fingerprint = with_fp
        for b, active in ((self.with_btn, with_fp), (self.without_btn, not with_fp)):
            b.setProperty("primary", active); b.setProperty("hero", active); b.setProperty("soft", not active)
            b.style().unpolish(b); b.style().polish(b); b.update(); refresh_button_icon(b)
        self.hint.setText(
            "A different fingerprint will be auto-assigned to every profile." if with_fp else
            "Profiles will be created without fingerprint settings.")


# ---------- Upgrade Plan (in-app form) ----------
UPGRADE_PLANS = [
    # key, name, monthly USD, profiles, new/day, openings/day, team
    ("free", "Free", 0, 5, 5, 20, 1),
    ("starter", "Starter", 7, 50, 20, 200, 2),
    ("pro", "Pro", 15, 200, 100, 1000, 5),
    ("business", "Business", 29, 500, 500, 5000, 10),
    ("custom", "Custom", None, None, None, None, None),
]
PAYMENT_OPTIONS = {
    "TRC20": {
        "label": "USDT · TRC20 (Tron)",
        "address": "TN6aZTufb47KX22y5M5rHc8nCCKiAsrD5H",
        "qr_b64": "iVBORw0KGgoAAAANSUhEUgAAAQgAAAEIAQAAAACLjVdSAAABF0lEQVR42u2ZwQ7DMAhD0f7/nz21gKHaofe9pNXW0pwsYwwJva04O9g7Ipfu6/q/Yo7qE2/rn3ZEg1YPGdlRIB7JjrzXT0axeNRrwnHwuLMkk4SOh4oVyY+EBqwfu77Mha0vLr1Zax8xQfMl+aBOE61vUP1owUgTMgAh8ShXWo7MvpWqpxuQFtemB1JP3b0ozJN2JFA9bVTarke3dkB+hKutI2F/Bs2XselbTETu993j+oU6/3j4sJbVCiLzZaFSuWNlYepHTPvyMCPQ/raHprJhtbRw+1vbkFj0IM8/tGdmYve3Y0TMD6z/mOmY4nEkI6HPG4odHqCy5+vqtj/w/lR7KjQTEK7/iG3DwqeWaP9xzvfPjp/1BfoxLb84MaLBAAAAAElFTkSuQmCC",
        "warning": "Send USDT on the TRC20 (Tron) network only. Do not send BEP20 or any other network to this address — funds sent on the wrong network cannot be recovered.",
    },
    "BEP20": {
        "label": "USDC · BEP20 (BNB Smart Chain)",
        "address": "0x6d25016275a77424f1ec05b4d51a49e7370cc388",
        "qr_b64": "iVBORw0KGgoAAAANSUhEUgAAAQgAAAEIAQAAAACLjVdSAAABEUlEQVR42u2ZSw6DQAxDrd7/zmkF+Tjtgn3fDBIKMGysxHYyiqels4O9Q/e6HnT/4m9felr/tEMFWuHxAWJwCSYeagwSFXuLxkOrduh4DNvkMxWPqCq5IGgmofJHBl8XVl9GerNCtlAz+SODaIw6QPLH+I7GorgEyB+dDMo4NHJDxKOyYnn2/ETlj5HdzI+A8ofpi/dzxStAPKZzMZtalUTMD+MRtU1N6eHh4f2bNbkBnn9MUmj1d1B9Ke4onfXpGlJvDQmZ0giKh3W0Y1KTXcD+I6aZ64kqd/4RsegVXC/LnXpuiD0/VdeMfQbP12csloMy0c8b6hYTkM/nFObgg8qnGWikpecgZP9xzvfPjp/1Bk6zN7Xm5qA+AAAAAElFTkSuQmCC",
        "warning": "Send USDC on the BEP20 (BNB Smart Chain) network only. Do not send TRC20 or any other network to this address — funds sent on the wrong network cannot be recovered.",
    },
}

def custom_monthly_price(profiles, openings, team):
    """Same formula the server uses: $0.06/profile + $0.005/opening/day
    + $2/team member, minimum $7/month."""
    return max(7.0, round(profiles * 0.06 + openings * 0.005 + team * 2, 2))

def _qr_pixmap(b64, size=150):
    pix = QPixmap()
    pix.loadFromData(base64.b64decode(b64), "PNG")
    return pix.scaled(size, size, Qt.AspectRatioMode.KeepAspectRatio,
                      Qt.TransformationMode.FastTransformation)

class UpgradePlanDialog(QDialog):
    """Complete in-app Upgrade Plan form (English, Demo 2 Violet styling).
    Opens inside the app — no external website. Submit sends the payment
    screenshot + details to the server, which saves a pending request for
    admin approval and forwards the screenshot to the owner email."""

    def __init__(self, parent):
        super().__init__(parent)
        self.win = parent
        self.t = _orbit_theme(parent)
        self.selected_plan = "pro"
        self.network = "TRC20"
        self.screenshot_path = ""
        self.setWindowTitle("Upgrade Plan - Orbit Browser")
        self.setModal(True)
        self.resize(1080, 820)
        self.setMinimumSize(940, 640)
        t = self.t
        self.setStyleSheet(
            f"QDialog {{ background: {t['bg']}; }}"
            f"QLabel {{ color: {t['text']}; background: transparent; }}"
            f"QLineEdit, QSpinBox {{ background: white; border: 1px solid {t['line']};"
            " border-radius: 12px; padding: 9px 42px 9px 12px; font-size: 13px; font-weight: 700;"
            f" color: {t['text']}; selection-background-color: {t['primary']}; selection-color: white; }}"
            f"QLineEdit {{ padding: 9px 12px; }}"
            f"QLineEdit:focus, QSpinBox:focus {{ border: 2px solid {t['primary']}; }}"
            f"QLineEdit:hover, QSpinBox:hover {{ border-color: {t['primary']}; }}"
            "QSpinBox::up-button, QSpinBox::down-button { subcontrol-origin: border; width: 32px;"
            " border: none; background: transparent; }"
            "QSpinBox::up-button { subcontrol-position: top right; }"
            "QSpinBox::down-button { subcontrol-position: bottom right; }"
            "QSpinBox::up-arrow, QSpinBox::down-arrow { image: none; width: 0; height: 0; }"
            f"QTableWidget {{ background: white; border: 1px solid {t['line']}; border-radius: 12px;"
            f" gridline-color: {t['soft']}; font-size: 12px; font-weight: 600; }}"
            f"QHeaderView::section {{ background: {t['soft']}; color: {t['deep']}; font-weight: 800;"
            " border: none; padding: 8px; }"
            f"QPushButton {{ background: white; color: {t['deep']}; border: 1px solid {t['line']};"
            " border-radius: 11px; padding: 9px 14px; font-size: 13px; font-weight: 800; }"
            f"QPushButton:hover {{ border: 2px solid {t['primary']}; color: {t['deep']};"
            f" background: {t['soft']}; }}"
            "QPushButton[primary=\"true\"] { background: qlineargradient(x1:0,y1:0,x2:1,y2:1,"
            f" stop:0 {t['primary']}, stop:0.75 {t['primary']}, stop:1 {t['primary2']}); color: white; border: none; }}"
            "QPushButton[primary=\"true\"]:hover { background: qlineargradient(x1:0,y1:0,x2:1,y2:1,"
            f" stop:0 {t['primary']}, stop:0.8 {t['primary']}, stop:1 {t['primary2']}); color: white;"
            f" border: 2px solid {t['primary2']}; }}"
            f"QPushButton:disabled {{ background: {t['chip']}; color: {t['muted']}; border: 1px solid {t['line']}; }}")
        root = QVBoxLayout(self); root.setContentsMargins(0, 0, 0, 0); root.setSpacing(0)
        head = QFrame()
        head.setStyleSheet(
            "QFrame { background: qlineargradient(x1:0, y1:0, x2:1, y2:1,"
            f" stop:0 {t.get('sidebar') or tc('sidebar')}, stop:0.55 {t.get('primary') or tc('primary')},"
            f" stop:1 {t.get('primary2') or tc('primary2')}); border: none; }}")
        hl = QVBoxLayout(head); hl.setContentsMargins(28, 20, 28, 18); hl.setSpacing(3)
        small = QLabel("ORBIT BROWSER · UPGRADE PLAN")
        small.setStyleSheet("color: rgba(255,255,255,200); font-size: 10px; font-weight: 800; letter-spacing: 2px; background: transparent;")
        hl.addWidget(small)
        big = QLabel("Choose your plan")
        big.setStyleSheet("color: white; font-size: 24px; font-weight: 800; background: transparent;")
        hl.addWidget(big)
        sub = QLabel("Pay with USDT (TRC20) or USDC (BEP20), attach your payment screenshot, and your plan is activated after approval. Your profiles and cookies stay saved — nothing is lost.")
        sub.setWordWrap(True)
        sub.setStyleSheet("color: rgba(255,255,255,220); font-size: 13px; font-weight: 600; background: transparent;")
        hl.addWidget(sub)
        root.addWidget(head)

        scroll = QScrollArea(); scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.Shape.NoFrame)
        body_w = QWidget(); body = QVBoxLayout(body_w)
        body.setContentsMargins(22, 18, 22, 18); body.setSpacing(14)
        scroll.setWidget(body_w)
        root.addWidget(scroll, 1)

        # Monthly / Yearly toggle + duration
        toggle_row = QHBoxLayout(); toggle_row.setSpacing(10)
        self.btn_monthly = btn("Monthly", primary=True)
        self.btn_yearly = btn("Yearly  ·  save 20%")
        self.btn_monthly.clicked.connect(lambda: self._set_billing(1))
        self.btn_yearly.clicked.connect(lambda: self._set_billing(12))
        toggle_row.addWidget(self.btn_monthly); toggle_row.addWidget(self.btn_yearly)
        toggle_row.addStretch()
        dur_cap = QLabel("Duration:"); dur_cap.setStyleSheet("font-weight: 800;")
        toggle_row.addWidget(dur_cap)
        self.duration = OrbitComboBox()
        for label, months in [("1 month", 1), ("3 months · save 5%", 3),
                              ("6 months · save 10%", 6), ("12 months · save 20%", 12)]:
            self.duration.addItem(label, months)
        self.duration.currentIndexChanged.connect(self._refresh_total)
        toggle_row.addWidget(self.duration)
        # Total right beside Duration: changing 1/3/6/12 months updates it
        # immediately, no need to scroll to the bottom total bar.
        self.top_total_label = QLabel("")
        self.top_total_label.setStyleSheet(
            f"font-size: 15px; font-weight: 800; color: white; background: {t['primary']};"
            " border-radius: 12px; padding: 10px 16px;")
        toggle_row.addWidget(self.top_total_label)
        body.addLayout(toggle_row)

        # Plan cards
        cards = QHBoxLayout(); cards.setSpacing(9)
        self.plan_cards = {}; self.plan_price_labels = {}
        for key, name, price, profiles, new_day, opens, team in UPGRADE_PLANS:
            card = QFrame(); card.setObjectName("planCard"); card.setCursor(Qt.CursorShape.PointingHandCursor); card.setMinimumWidth(0)
            cl = QVBoxLayout(card); cl.setContentsMargins(14, 14, 14, 14); cl.setSpacing(5)
            nm = QLabel(name); nm.setStyleSheet("font-size: 15px; font-weight: 800;")
            cl.addWidget(nm)
            pr = QLabel("Free" if price == 0 else ("Build your own" if price is None else f"${price}/month"))
            pr.setStyleSheet(f"font-size: 17px; font-weight: 800; color: {t['primary']};")
            pr.setWordWrap(True)
            cl.addWidget(pr); self.plan_price_labels[key] = pr
            if key == "custom":
                detail = "Choose profiles, openings and team size — price calculates automatically."
            else:
                detail = f"{profiles} profiles\n{opens:,} openings/day\n{team} team member(s)"
            dt = QLabel(detail); dt.setWordWrap(True)
            dt.setStyleSheet(f"font-size: 12px; font-weight: 600; color: {t['muted']};")
            cl.addWidget(dt)
            pick = btn("Current plan" if key == "free" else "Select plan",
                       primary=(key == self.selected_plan))
            pick.setEnabled(key != "free")
            pick.clicked.connect(lambda _=False, k=key: self._select_plan(k))
            cl.addWidget(pick)
            card.mousePressEvent = lambda _e, k=key: self._select_plan(k) if k != "free" else None
            cards.addWidget(card, 1)
            self.plan_cards[key] = (card, pick)
        body.addLayout(cards)

        # Comparison table
        comp_title = QLabel("Compare all plans")
        comp_title.setStyleSheet("font-size: 16px; font-weight: 800;")
        body.addWidget(comp_title)
        table = QTableWidget(6, 6); self.compare_table = table
        table.setHorizontalHeaderLabels(["Feature", "Free", "Starter", "Pro", "Business", "Custom"])
        table.verticalHeader().setVisible(False)
        table.setEditTriggers(QTableWidget.EditTrigger.NoEditTriggers)
        table.horizontalHeader().setSectionResizeMode(QHeaderView.ResizeMode.Stretch)
        table.setMinimumHeight(238)
        rows = [
            ("Price / month", "$0", "$7", "$15", "$29", "Calculated"),  # row 0 rewritten per duration in _refresh_total
            ("Profiles", "5", "50", "200", "500", "Your choice"),
            ("New profiles / day", "5", "20", "100", "500", "Profiles ÷ 5"),
            ("Openings / day", "20", "200", "1,000", "5,000", "Your choice"),
            ("Team members", "1", "2", "5", "10", "Your choice"),
            ("Server sync + encrypted session", "✓", "✓", "✓", "✓", "✓"),
        ]
        for r, row in enumerate(rows):
            for c, val in enumerate(row):
                item = QTableWidgetItem(val)
                item.setTextAlignment(Qt.AlignmentFlag.AlignCenter)
                if c == 0:
                    item.setTextAlignment(Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft)
                table.setItem(r, c, item)
        body.addWidget(table)

        # Custom calculator
        self.custom_card = QFrame()
        self.custom_card.setObjectName("customCard"); self.custom_card.setStyleSheet(f"#customCard {{ background: white; border: 2px solid {t['primary2']}; border-radius: 16px; }}")
        ccl = QVBoxLayout(self.custom_card); ccl.setContentsMargins(18, 16, 18, 16); ccl.setSpacing(10)
        ct = QLabel("Custom plan calculator")
        ct.setStyleSheet("font-size: 16px; font-weight: 800;")
        ccl.addWidget(ct)
        csub = QLabel("Choose your quantity — the price updates automatically. "
                      "($0.06 per profile + $0.005 per opening/day + $2 per team member, minimum $7/month.) "
                      "On approval, exactly these custom limits are applied to your account.")
        csub.setWordWrap(True); csub.setStyleSheet(f"font-size: 12px; font-weight: 600; color: {t['muted']};")
        ccl.addWidget(csub)
        spin_row = QHBoxLayout(); spin_row.setSpacing(14)
        self.custom_profiles = self._spin(spin_row, "Profiles", 10, 5000, 100, 10)
        self.custom_opens = self._spin(spin_row, "Openings / day", 50, 20000, 500, 50)
        self.custom_team = self._spin(spin_row, "Team members", 1, 100, 2, 1)
        ccl.addLayout(spin_row)
        body.addWidget(self.custom_card)

        # Payment options
        pay_title = QLabel("Payment — choose one network")
        pay_title.setStyleSheet("font-size: 16px; font-weight: 800;")
        body.addWidget(pay_title)
        pay_row = QHBoxLayout(); pay_row.setSpacing(12)
        self.pay_cards = {}
        for net, opt in PAYMENT_OPTIONS.items():
            card = QFrame(); card.setObjectName("payCard")
            pl = QVBoxLayout(card); pl.setContentsMargins(16, 14, 16, 14); pl.setSpacing(8)
            top = QHBoxLayout()
            nm = QLabel(opt["label"]); nm.setStyleSheet("font-size: 14px; font-weight: 800;")
            top.addWidget(nm); top.addStretch()
            sel = btn("Selected" if net == self.network else "Use this network",
                      primary=(net == self.network))
            sel.clicked.connect(lambda _=False, n=net: self._select_network(n))
            top.addWidget(sel); pl.addLayout(top)
            qr = QLabel(); qr.setAlignment(Qt.AlignmentFlag.AlignCenter)
            qr.setPixmap(_qr_pixmap(opt["qr_b64"], 150))
            pl.addWidget(qr)
            addr = QLineEdit(opt["address"]); addr.setReadOnly(True)
            addr.setAlignment(Qt.AlignmentFlag.AlignCenter)
            pl.addWidget(addr)
            copy_b = btn("Copy address")
            copy_b.clicked.connect(lambda _=False, a=opt["address"], n=net: self._copy_address(a, n))
            pl.addWidget(copy_b)
            warn = QLabel(opt["warning"]); warn.setWordWrap(True)
            warn.setStyleSheet("font-size: 11px; font-weight: 700; color: #b45309;")
            pl.addWidget(warn)
            pay_row.addWidget(card, 1)
            self.pay_cards[net] = (card, sel)
        body.addLayout(pay_row)

        # Account + submission fields
        form_title = QLabel("Your details")
        form_title.setStyleSheet("font-size: 16px; font-weight: 800;")
        body.addWidget(form_title)
        cu = self.win.data.get("current_user") or {}
        self.username = QLineEdit(cu.get("name") or "")
        self.username.setPlaceholderText("Username")
        body.addWidget(self._field("Username *", self.username))
        note = QLabel("Enter the same username you used when registering. "
                      "If the username does not match your registered account, your plan cannot be activated.")
        note.setWordWrap(True)
        note.setStyleSheet("font-size: 12px; font-weight: 700; color: #b45309;")
        body.addWidget(note)
        self.account_email = QLineEdit(cu.get("email") or self.win.server_email())
        self.account_email.setPlaceholderText("Account email (the email you registered with)")
        body.addWidget(self._field("Account email *", self.account_email))
        self.contact_email = QLineEdit(cu.get("email") or self.win.server_email())
        self.contact_email.setPlaceholderText("Contact email (we reply here)")
        body.addWidget(self._field("Contact email *", self.contact_email))
        self.tx_hash = QLineEdit()
        self.tx_hash.setPlaceholderText("Transaction hash / TxID (optional, helps faster approval)")
        body.addWidget(self._field("TxHash (optional)", self.tx_hash))

        shot_row = QHBoxLayout(); shot_row.setSpacing(12)
        attach = btn("Attach payment screenshot *", primary=True, icon="import")
        attach.clicked.connect(self._attach_screenshot)
        shot_row.addWidget(attach)
        self.shot_label = QLabel("No screenshot attached yet.")
        self.shot_label.setStyleSheet(f"font-size: 12px; font-weight: 700; color: {t['muted']};")
        shot_row.addWidget(self.shot_label, 1)
        self.shot_preview = QLabel(); self.shot_preview.setFixedSize(120, 84)
        self.shot_preview.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.shot_preview.setStyleSheet(f"background: white; border: 1px dashed {t['primary2']}; border-radius: 10px;")
        shot_row.addWidget(self.shot_preview)
        body.addLayout(shot_row)

        self.total_label = QLabel("")
        self.total_label.setWordWrap(True)
        self.total_label.setStyleSheet(
            f"font-size: 16px; font-weight: 800; color: {t['deep']}; background: {t['soft']};"
            f" border: 1px solid {t['line']}; border-radius: 12px; padding: 13px 16px;")
        body.addWidget(self.total_label)
        self.status_label = QLabel("")
        self.status_label.setWordWrap(True)
        self.status_label.setStyleSheet("font-size: 13px; font-weight: 700;")
        body.addWidget(self.status_label)

        foot = QHBoxLayout(); foot.setContentsMargins(28, 14, 28, 20); foot.setSpacing(10)
        cancel = btn("Close"); cancel.setMinimumHeight(46)
        cancel.clicked.connect(self.reject)
        foot.addWidget(cancel)
        self.submit_btn = btn("Submit upgrade request", primary=True, hero=True, icon="upgrade")
        self.submit_btn.setMinimumHeight(46)
        self.submit_btn.clicked.connect(self._submit)
        foot.addWidget(self.submit_btn, 1)
        root.addLayout(foot)

        self._select_plan(self.selected_plan)
        self._select_network(self.network)
        self._refresh_total()

    def _spin(self, row, caption, lo, hi, value, step):
        box = QVBoxLayout(); box.setSpacing(4)
        cap = QLabel(caption); cap.setStyleSheet("font-size: 12px; font-weight: 800;")
        box.addWidget(cap)
        spin = OrbitSpinBox(); spin.setRange(lo, hi); spin.setValue(value)
        spin.setSingleStep(step); spin.setMinimumHeight(42)
        spin.valueChanged.connect(self._refresh_total)
        box.addWidget(spin); row.addLayout(box, 1)
        return spin

    def _field(self, caption, widget):
        box = QWidget(); lay = QVBoxLayout(box)
        lay.setContentsMargins(0, 0, 0, 0); lay.setSpacing(4)
        cap = QLabel(caption); cap.setStyleSheet("font-size: 12px; font-weight: 800;")
        lay.addWidget(cap); widget.setMinimumHeight(42); lay.addWidget(widget)
        return box

    def _set_billing(self, months):
        idx = self.duration.findData(months)
        if idx >= 0:
            self.duration.setCurrentIndex(idx)
        self._refresh_total()

    def _select_plan(self, key):
        if key == "free":
            return
        self.selected_plan = key
        for k, (card, pick) in self.plan_cards.items():
            active = k == key
            card.setStyleSheet(
                "#planCard { background: %s; border: %dpx solid %s; border-radius: 16px; }"
                % (self.t["soft"] if active else "white", 2 if active else 1,
                   self.t["primary"] if active else self.t["line"]))
            if k != "free":
                pick.setText("Selected" if active else "Select plan")
                pick.setProperty("primary", active)
                pick.style().unpolish(pick); pick.style().polish(pick)
        self.custom_card.setVisible(key == "custom")
        self._refresh_total()

    def _select_network(self, net):
        self.network = net
        for n, (card, sel) in self.pay_cards.items():
            active = n == net
            card.setStyleSheet(
                "#payCard { background: %s; border: %dpx solid %s; border-radius: 16px; }"
                % (self.t["soft"] if active else "white", 2 if active else 1,
                   self.t["primary"] if active else self.t["line"]))
            sel.setText("Selected" if active else "Use this network")
            sel.setProperty("primary", active)
            sel.style().unpolish(sel); sel.style().polish(sel)
        self._refresh_total()

    def _copy_address(self, address, net):
        QApplication.clipboard().setText(address)
        self.status_label.setStyleSheet("font-size: 13px; font-weight: 700; color: #15803d;")
        self.status_label.setText(f"{net} address copied. Please double-check the network before sending.")

    def _monthly(self):
        if self.selected_plan == "custom":
            return custom_monthly_price(self.custom_profiles.value(),
                                        self.custom_opens.value(),
                                        self.custom_team.value())
        return next(p[2] for p in UPGRADE_PLANS if p[0] == self.selected_plan)

    def _total(self):
        months = int(self.duration.currentData() or 1)
        disc = {12: 0.8, 6: 0.9, 3: 0.95}.get(months, 1.0)
        return round(self._monthly() * months * disc, 2), months, disc

    def _refresh_total(self):
        if not hasattr(self, "total_label"):
            return
        total, months, disc = self._total()
        name = next(p[1] for p in UPGRADE_PLANS if p[0] == self.selected_plan)
        extra = ""
        if self.selected_plan == "custom":
            extra = (f" · {self.custom_profiles.value():,} profiles, "
                     f"{self.custom_opens.value():,} openings/day, "
                     f"{self.custom_team.value()} team member(s)")
        saved = "" if disc == 1 else f" (you save {round((1-disc)*100)}%)"
        self.total_label.setText(
            f"Total to pay: ${total:,.2f}  ·  {name} plan{extra}  ·  "
            f"${self._monthly():,.2f}/month × {months} month(s){saved}  ·  "
            f"pay via {self.network}")
        for b, on in ((self.btn_monthly, months == 1), (self.btn_yearly, months == 12)):
            b.setProperty("primary", on); b.style().unpolish(b); b.style().polish(b)
        # Compare table price row follows the selected duration too.
        ct = getattr(self, "compare_table", None)
        if ct is not None:
            cm = custom_monthly_price(self.custom_profiles.value(),
                                      self.custom_opens.value(),
                                      self.custom_team.value())
            vals = [f"Price / {months} month(s)" if months > 1 else "Price / month",
                    "$0"] + [f"${price * months * disc:,.2f}" for _k, _n, price, *_r in UPGRADE_PLANS[1:4]] + [f"${cm * months * disc:,.2f}"]
            for c, val in enumerate(vals):
                item = ct.item(0, c)
                if item is not None:
                    item.setText(val)
        if hasattr(self, "top_total_label"):
            self.top_total_label.setText(f"Total: ${total:,.2f} / {months} month(s)")
        # Plan cards show the duration total too, not only $/month.
        for key, _name, price, *_rest in UPGRADE_PLANS:
            lab = getattr(self, "plan_price_labels", {}).get(key)
            if lab is None:
                continue
            if price == 0:
                lab.setText("Free")
            elif price is None:
                cm = custom_monthly_price(self.custom_profiles.value(),
                                          self.custom_opens.value(),
                                          self.custom_team.value())
                lab.setText(f"${cm * months * disc:,.2f} total\n${cm:,.2f}/month × {months}{saved}")
            else:
                lab.setText(f"${price * months * disc:,.2f} total\n${price}/month × {months}{saved}")

    def _attach_screenshot(self):
        path, _ = QFileDialog.getOpenFileName(
            self, "Attach payment screenshot", "",
            "Images (*.png *.jpg *.jpeg *.webp *.bmp)")
        if not path:
            return
        size = Path(path).stat().st_size
        if size > 2500000:
            self._error("Screenshot is too large (max about 2.5 MB). Please attach a smaller image.")
            return
        self.screenshot_path = path
        self.shot_label.setText(f"Attached: {Path(path).name} ({size/1024:.0f} KB)")
        pix = QPixmap(path)
        if not pix.isNull():
            self.shot_preview.setPixmap(pix.scaled(
                116, 80, Qt.AspectRatioMode.KeepAspectRatio,
                Qt.TransformationMode.SmoothTransformation))

    def _error(self, message):
        self.status_label.setStyleSheet("font-size: 13px; font-weight: 700; color: #dc2626;")
        self.status_label.setText(message)

    def _submit(self):
        username = self.username.text().strip()
        account_email = self.account_email.text().strip()
        contact_email = self.contact_email.text().strip()
        if not username:
            return self._error("Please enter your username — the same username you used when registering, otherwise your plan cannot be activated.")
        if "@" not in account_email or "." not in account_email.split("@")[-1]:
            return self._error("Please enter a valid account email.")
        if "@" not in contact_email or "." not in contact_email.split("@")[-1]:
            return self._error("Please enter a valid contact email.")
        if not self.screenshot_path:
            return self._error("Please attach your payment screenshot.")
        if not self.win.is_server_user():
            return self._error("Please sign in with your Orbit Browser account first (not the offline demo), then submit your upgrade request.")
        total, months, _disc = self._total()
        raw = Path(self.screenshot_path).read_bytes()
        ext = Path(self.screenshot_path).suffix.lower()
        mime = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
                ".webp": "image/webp", ".bmp": "image/bmp"}.get(ext, "image/png")
        payload = {
            "username": username, "account_email": account_email,
            "contact_email": contact_email, "plan": self.selected_plan,
            "duration_months": months, "amount": total, "network": self.network,
            "tx_hash": self.tx_hash.text().strip(),
            "screenshot_name": Path(self.screenshot_path).name,
            "screenshot_mime": mime,
            "screenshot_b64": base64.b64encode(raw).decode(),
        }
        if self.selected_plan == "custom":
            payload.update({"custom_profiles": self.custom_profiles.value(),
                            "custom_opens": self.custom_opens.value(),
                            "custom_team": self.custom_team.value()})
        self.submit_btn.setEnabled(False)
        self.submit_btn.setText("Submitting…")
        self.status_label.setStyleSheet(f"font-size: 13px; font-weight: 700; color: {self.t['deep']};")
        self.status_label.setText("Submitting your upgrade request…")
        QApplication.processEvents()
        status, resp = server_request("POST", "/api/upgrade-request", payload,
                                      token=self.win.server_token(), timeout=40)
        self.submit_btn.setEnabled(True)
        self.submit_btn.setText("Submit upgrade request")
        if resp.get("ok"):
            msg = ("Thank you. Your payment proof has been received and your upgrade "
                   "request is now pending approval. Please wait while we review it — "
                   "your selected plan will be activated on this account as soon as it "
                   "is approved. No further action is needed from you right now.")
            self.status_label.setStyleSheet("font-size: 13px; font-weight: 700; color: #15803d;")
            self.status_label.setText(msg)
            orbit_message(self, "Upgrade request received", msg, kind="success",
                          headline="Payment proof received", primary_text="Done")
            self.accept()
        else:
            self._error(resp.get("error") or f"Submission failed ({status}). Please try again.")


class MainWindow(QMainWindow):
    def __init__(self):
        super().__init__()
        self.data = load_data()
        self.setWindowTitle("Orbit Browser")
        self.setWindowIcon(app_icon())
        self.setMinimumSize(360, 300)
        self.resize(360, 440)  # login window: sirf chota login/register box
        self.stack = QStackedWidget(); self.setCentralWidget(self.stack)
        self.login_page = self.build_login()
        self.app_page = self.build_app()
        self.stack.addWidget(self.login_page); self.stack.addWidget(self.app_page)
        self.apply_theme(self.data.get("theme", "Violet Orbit"))
        self.logged_in = False
        # Windows notification area (system tray): app notifications also
        # appear as real Windows toasts, next to the in-app cards.
        self.tray = QSystemTrayIcon(app_icon(), self)
        self.tray.setToolTip("Orbit Browser")
        if QSystemTrayIcon.isSystemTrayAvailable():
            self.tray.show()
        self.stack.setCurrentWidget(self.login_page)  # Login/Register first, before the app
        if self.data.get("settings", {}).get("auto_clear_cache", True):
            clear_cache()  # leftover cache from the last run: keep disk use minimal
        self.refresh_all(); self.refresh_engine_ui(); self.refresh_storage(); self._refresh_account_ui()
        # Persistent sign-in: aik dafa sign in ho jaye to app reopen par
        # signed in hi khulay; sirf khud Logout karne par logout ho.
        if not self._restore_session():
            self._fit_login_window()
            QTimer.singleShot(0, self._fit_login_window)
        QShortcut(QKeySequence("Ctrl+N"), self, activated=lambda: self.create_profile() if self.logged_in else None)
        QTimer.singleShot(2500, self.check_for_updates)
        for i in range(8):
            QShortcut(QKeySequence(f"Ctrl+{i+1}"), self,
                      activated=lambda i=i: (self.stack.setCurrentWidget(self.app_page), self.show_section(i)) if self.logged_in else None)

    def closeEvent(self, event):
        if self.data.get("settings", {}).get("auto_clear_cache", True):
            clear_cache()  # cache deleted on close; profiles/cookies/settings stay
        super().closeEvent(event)

    def eventFilter(self, obj, event):
        if obj is getattr(self, "search", None) and hasattr(self, "search_box"):
            if event.type() in (QEvent.Type.FocusIn, QEvent.Type.FocusOut):
                self.search_box.setProperty(
                    "focused", event.type() == QEvent.Type.FocusIn)
                self.search_box.style().unpolish(self.search_box)
                self.search_box.style().polish(self.search_box)
        return super().eventFilter(obj, event)

    def resizeEvent(self, event):
        super().resizeEvent(event)
        if hasattr(self, "_toasts"):
            self._layout_toasts()
        self._fit_profile_columns()

    def _fit_profile_columns(self):
        """Responsive profile table + topbar: tick/Tag/Last Opened kabhi
        cut nahi; jagah kam ho to Profile Name/Group/Proxy/Operation
        shrink hotay hain, bohat chhoti window par table scroll hota hai
        lekin koi column andar se cut nahi hota."""
        # Topbar responsive
        w = self.width()
        if hasattr(self, "search_box"):
            self.search_box.setMaximumWidth(380 if w >= 1400 else 320 if w >= 1200 else 264)
        if hasattr(self, "account_btn"):
            self.account_btn.setFixedSize(204 if w >= 1400 else 176 if w >= 1120 else 164, 52)
        if hasattr(self, "help_btn"):
            self.help_btn.setVisible(w >= 1280)
        if hasattr(self, "theme_btn"):
            self.theme_btn.setVisible(w >= 1040)
        if hasattr(self, "top_user_sub"):
            self.top_user_sub.setVisible(w >= 1400)
        hgt = self.height()
        for _i, _b in getattr(self, "nav_buttons", []):
            _b.setMinimumHeight(36 if hgt < 840 else 38)
        if hasattr(self, "how_btn"):
            self.how_btn.setMinimumHeight(38 if hgt < 840 else 42)
        for _m in getattr(self, "usage_meters", []):
            _m.setVisible(hgt >= 840)
        if hasattr(self, "user_label"):
            self.user_label.setVisible(hgt >= 840)
        t = getattr(self, "profile_table", None)
        if t is None:
            return
        avail = t.viewport().width()
        if avail < 400:
            avail = max(400, w - 246 - 28)
        pref = [56, 48, 128, 92, 300, 150, 148, 292]
        comp = [48, 44, 80, 78, 150, 118, 112, 256]
        if avail >= sum(pref):
            widths = list(pref)
            widths[4] += avail - sum(pref)
        elif avail >= sum(comp):
            widths = list(comp)
            extra = avail - sum(comp)
            # Extra jagah pehle Profile Name, phir baqi apni cap tak
            for col in (4, 2, 7, 6, 5, 3, 0, 1):
                add = min(extra, pref[col] - widths[col]) if col != 4 else min(extra, 170)
                widths[col] += add; extra -= add
                if extra <= 0:
                    break
            if extra > 0:
                widths[4] += extra
        else:
            widths = list(comp)
            widths[4] = max(108, comp[4] - (sum(comp) - avail))
        for col, cw in enumerate(widths):
            t.setColumnWidth(col, int(cw))

    # ---------- theme ----------
    def apply_theme(self, name):
        if name not in THEMES: name = "Violet Orbit"
        self.data["theme"] = name; save_data(self.data)
        t = dict(THEMES[name]); self.theme = t
        global _CURRENT_THEME; _CURRENT_THEME = dict(t)
        light_sidebar = name == "Light Clean"
        side_text = t["text"] if light_sidebar else "#e5e7eb"
        side_muted = t["side_muted"]
        side_hover = t["chip"] if light_sidebar else "rgba(255,255,255,26)"
        side_hover_text = t["deep"] if light_sidebar else "#ffffff"
        plan_bg = t["chip"] if light_sidebar else "rgba(255,255,255,28)"
        plan_line = t["line"] if light_sidebar else "rgba(255,255,255,44)"
        self.setStyleSheet(f"""
            QMainWindow, QWidget {{ background: {t['bg']}; color: {t['text']}; font-family: 'Segoe UI', Arial; font-size: 14px; }}
            #sidebar {{ background: qlineargradient(x1:0, y1:0, x2:0, y2:1, stop:0 {t['sidebar']}, stop:1 {t['sidebar2']}); }}
            #sidebar QLabel {{ background: transparent; color: {side_text}; }}
            #brandName {{ font-size: 20px; font-weight: 700; color: {'#1f2430' if light_sidebar else '#ffffff'}; }}
            #brandSub {{ font-size: 11px; color: {side_text}; }}
            QListWidget#nav {{ background: transparent; border: none; outline: none; }}
            QListWidget#nav::item {{ color: {side_text}; padding: 11px 14px; border-radius: 8px; margin: 2px 8px; }}
            QListWidget#nav::item:selected {{ background: {t['primary']}; color: white; font-weight: 600; }}
            QListWidget#nav::item:hover {{ background: {t['primary2']}; color: white; }}
            #pageTitle {{ font-size: 24px; font-weight: 800; }}
            #muted {{ color: {t['muted']}; }}
            QPushButton {{ background: {t['card']}; border: 1px solid {t['line']}; border-radius: 12px;
                           padding: 8px 14px; font-weight: 700; color: {t['text']}; }}
            QPushButton:hover {{ border-color: {t['primary']}; color: {t['primary']}; background: {t['soft']}; }}
            QPushButton:pressed {{ background: {t['chip']}; padding-top: 10px; padding-bottom: 6px; }}
            QPushButton:focus {{ border: 2px solid {t['primary']}; }}
            QPushButton:disabled {{ background: {t['chip']}; color: {t['muted']}; border-color: {t['line']}; }}
            QPushButton[soft="true"] {{ background: {t['soft']}; border: 1px solid {t['line']}; color: {t['primary']}; }}
            QPushButton[soft="true"]:hover {{ background: {t['chip']}; border-color: {t['primary']}; color: {t['primary']}; }}
            QPushButton[primary="true"] {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:1,
                                           stop:0 {t['primary']}, stop:0.72 {t['primary']}, stop:1 {t['primary2']});
                                           color: white; border: 1px solid {t['primary']}; }}
            QPushButton[primary="true"]:hover {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:1,
                                                 stop:0 {t['primary']}, stop:0.8 {t['primary']}, stop:1 {t['primary2']});
                                                 color: white; border: 2px solid {t['primary2']}; }}
            QPushButton[primary="true"]:pressed {{ background: {t['primary']}; padding-top: 10px; padding-bottom: 6px; }}
            QPushButton[primary="true"]:focus {{ border: 2px solid {t['primary2']}; }}
            QPushButton[hero="true"] {{ border-radius: 14px; padding: 10px 22px; font-size: 15px; font-weight: 800; }}
            QPushButton[hero="true"]:pressed {{ padding-top: 12px; padding-bottom: 8px; }}
            QPushButton[danger="true"] {{ color: #dc2626; }}
            QPushButton[danger="true"]:hover {{ background: #fef2f2; border-color: #fca5a5; color: #dc2626; }}
            QLineEdit, QTextEdit {{ background: qlineargradient(x1:0, y1:0, x2:0, y2:1,
                                    stop:0 #ffffff, stop:1 {t['soft']});
                                    border: 1px solid {t['line']}; border-radius: 13px;
                                    padding: 10px 14px; min-height: 22px; font-weight: 600; color: {t['text']};
                                    selection-background-color: {t['primary']}; selection-color: white; }}
            QLineEdit:hover, QTextEdit:hover {{ border-color: {t['primary']}; }}
            #searchBox {{ background: qlineargradient(x1:0, y1:0, x2:0, y2:1,
                          stop:0 #ffffff, stop:1 {t['soft']});
                          border: 1px solid {t['line']}; border-radius: 14px; }}
            #searchBox:hover {{ border-color: {t['primary']}; }}
            #searchBox[focused="true"] {{ border: 2px solid {t['primary']}; }}
            #searchBox QLineEdit {{ background: transparent; border: none;
                                    padding: 0px; min-height: 0px; }}
            #searchBox QLineEdit:focus {{ background: transparent; border: none; }}
            #searchIcon {{ background: transparent; border: none; }}
            QLineEdit:focus, QTextEdit:focus {{ border: 2px solid {t['primary']};
                                                background: qlineargradient(x1:0, y1:0, x2:0, y2:1,
                                                stop:0 #ffffff, stop:1 {t['soft']}); }}
            QLineEdit:disabled, QTextEdit:disabled {{ background: {t['chip']}; color: {t['muted']}; }}
            QComboBox {{ background: transparent; border: none; padding: 8px 48px 8px 16px;
                         min-height: 26px; font-weight: 600; color: {t['text']}; }}
            QComboBox:disabled {{ color: {t['muted']}; }}
            QComboBox::drop-down {{ subcontrol-origin: padding; subcontrol-position: center right;
                                    width: 36px; border: none; background: transparent; }}
            QComboBox::down-arrow {{ image: none; width: 0; height: 0; }}
            QSpinBox {{ background: qlineargradient(x1:0, y1:0, x2:0, y2:1, stop:0 #ffffff, stop:1 {t['soft']});
                        border: 1px solid {t['line']}; border-radius: 13px;
                        padding: 9px 42px 9px 14px; min-height: 24px; font-weight: 700; color: {t['text']};
                        selection-background-color: {t['primary']}; selection-color: white; }}
            QSpinBox:hover {{ border-color: {t['primary']}; }}
            QSpinBox:focus {{ border: 2px solid {t['primary']}; }}
            QSpinBox::up-button, QSpinBox::down-button {{ subcontrol-origin: border; width: 32px;
                        border: none; background: transparent; }}
            QSpinBox::up-button {{ subcontrol-position: top right; }}
            QSpinBox::down-button {{ subcontrol-position: bottom right; }}
            QSpinBox::up-arrow, QSpinBox::down-arrow {{ image: none; width: 0; height: 0; }}
            QCheckBox {{ spacing: 10px; font-weight: 600; color: {t['text']}; background: transparent; }}
            QCheckBox::indicator {{ width: 26px; height: 26px; border-radius: 8px;
                                    border: 1.5px solid {t['line']}; background: white; }}
            QCheckBox::indicator:hover {{ border-color: {t['primary']}; background: {t['soft']}; }}
            QCheckBox::indicator:checked {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:1,
                                            stop:0 {t['primary']}, stop:1 {t['primary2']});
                                            border-color: {t['primary']}; }}
            QCheckBox::indicator:disabled {{ background: {t['chip']}; border-color: {t['line']}; }}
            QTableWidget {{ background: white; border: 1px solid {t['line']}; border-radius: 18px;
                            gridline-color: {t['line']}; outline: none; }}
            QTableWidget::item {{ padding: 4px 8px; border: none; font-size: 13px; }}
            QTableWidget::item:alternate {{ background: {t['soft']}; }}
            QTableWidget::item:hover {{ background: {t['soft']}; }}
            QTableWidget::item:selected {{ background: {t['soft']}; color: {t['text']}; }}
            QHeaderView::section {{ background: qlineargradient(x1:0, y1:0, x2:0, y2:1,
                                    stop:0 {t['soft']}, stop:1 {t['chip']});
                                    border: none; border-bottom: 2px solid {t['line']};
                                    padding: 12px 6px; font-weight: 800; font-size: 11px; color: {t['primary']}; }}
            QTabWidget::pane {{ border: 1px solid {t['line']}; border-radius: 16px; background: white; top: -1px; }}
            QTabBar {{ background: transparent; }}
            QTabBar::tab {{ background: {t['chip']}; color: {t['muted']}; border: 1px solid {t['line']};
                            border-bottom: none; border-top-left-radius: 12px; border-top-right-radius: 12px;
                            padding: 11px 20px; margin-right: 5px; font-weight: 700; }}
            QTabBar::tab:hover {{ background: {t['soft']}; color: {t['primary']}; }}
            QTabBar::tab:selected {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
                                      stop:0 {t['primary']}, stop:0.8 {t['primary']}, stop:1 {t['primary2']});
                                      color: white; border-color: {t['primary']}; font-weight: 800; }}
            QTabBar::tab:selected:hover {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
                                      stop:0 {t['primary']}, stop:0.8 {t['primary']}, stop:1 {t['primary2']});
                                      color: white; }}
            #fpCard {{ background: white; border: 1px solid {t['line']}; border-radius: 16px; }}
            #fpSection {{ font-size: 12px; font-weight: 800; color: {t['primary']};
                          letter-spacing: 1px; background: transparent; }}
            #fieldLabel {{ font-size: 12px; font-weight: 700; color: {t['muted']}; background: transparent; }}
            #fpScroll {{ background: transparent; border: none; }}
            QDialog QLabel {{ background: transparent; font-weight: 600; }}
            QDialog {{ background: qlineargradient(x1:0, y1:0, x2:0, y2:1,
                       stop:0 {t['bg']}, stop:1 {t['soft']}); }}
            QToolTip {{ background: {t['sidebar']}; color: white; border: 1px solid {t['primary']};
                        border-radius: 10px; padding: 7px 11px; font-size: 12px; font-weight: 600; }}
            QMenu {{ background: white; border: 1px solid {t['line']}; border-radius: 14px; padding: 7px; }}
            QMenu::item {{ border-radius: 10px; padding: 9px 16px; font-weight: 600; color: {t['text']}; }}
            QMenu::item:selected {{ background: {t['soft']}; color: {t['primary']}; }}
            QMenu::item:disabled {{ color: {t['muted']}; font-weight: 800; }}
            QMenu::separator {{ height: 1px; background: {t['line']}; margin: 6px 10px; }}
            QScrollBar:vertical {{ background: transparent; width: 9px; margin: 4px 2px; }}
            QScrollBar::handle:vertical {{ background: {t['line']}; border-radius: 4px; min-height: 34px; }}
            QScrollBar::handle:vertical:hover {{ background: {t['primary']}; }}
            QScrollBar:horizontal {{ background: transparent; height: 9px; margin: 2px 4px; }}
            QScrollBar::handle:horizontal {{ background: {t['line']}; border-radius: 4px; min-width: 34px; }}
            QScrollBar::handle:horizontal:hover {{ background: {t['primary']}; }}
            QScrollBar::add-line, QScrollBar::sub-line {{ width: 0; height: 0; }}
            QScrollBar::add-page, QScrollBar::sub-page {{ background: transparent; }}
            #loginCard {{ background: white; border: 1px solid {t['line']}; border-radius: 22px; }}
            #statCard {{ background: qlineargradient(x1:0, y1:0, x2:0, y2:1, stop:0 #ffffff, stop:1 {t['soft']});
                         border: 1px solid {t['line']}; border-radius: 18px; }}
            #topBar {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:0, stop:0 #ffffff, stop:1 {t['soft']}); border-bottom: 1.5px solid {t['line']}; }}
            #topTitle {{ font-size: 19px; font-weight: 800; background: transparent; }}
            #navBtn {{ background: transparent; border: none; color: {side_muted}; text-align: left;
                       padding: 7px 14px; margin: 2px 0; border-radius: 12px; font-size: 13px; font-weight: 600; }}
            #navBtn:hover {{ background: {side_hover}; color: {side_hover_text}; }}
            #navBtn[active="true"] {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
                                      stop:0 {t['primary']}, stop:0.8 {t['primary']}, stop:1 {t['primary2']});
                                      color: white; font-weight: 800; }}
            #navBtn[active="true"]:hover {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
                                      stop:0 {t['primary']}, stop:0.8 {t['primary']}, stop:1 {t['primary2']});
                                      color: white; }}
            #navSection {{ color: {side_muted}; font-size: 10px; font-weight: 800; letter-spacing: 2px; background: transparent; padding: 0px; margin: 0; }}
            #planCard {{ background: {plan_bg}; border: 1px solid {plan_line}; border-radius: 14px; }}
            #avatar {{ background: qlineargradient(x1:0,y1:0,x2:1,y2:1, stop:0 {t['primary']}, stop:1 {t['primary2']}); color: white; border-radius: 18px; font-weight: 800; }}
            #tagPill {{ background: {t['soft']}; color: {t['primary']}; border-radius: 9px; padding: 4px 10px; font-weight: 800; font-size: 11px; }}
            #statNum {{ font-size: 21px; font-weight: 800; color: {t['text']}; background: transparent; }}
            #toast {{ background: white; border: 1px solid {t['line']}; border-radius: 18px; }}
            #toastTitle {{ font-size: 16px; font-weight: 800; background: transparent; }}
            #toastBody {{ color: {t['muted']}; background: transparent; font-size: 13px; }}
            #toastIcon {{ background: qlineargradient(x1:0,y1:0,x2:1,y2:1, stop:0 {t['primary']}, stop:1 {t['primary2']});
                          color: white; border-radius: 23px; font-size: 20px; font-weight: 800; }}
            #toastClose {{ background: transparent; border: none; color: {t['muted']};
                           font-size: 16px; font-weight: 700; padding: 0px; }}
            #toastClose:hover {{ color: {t['primary']}; background: {t['soft']}; border-radius: 11px; }}
            QProgressBar {{ background: {t['chip']}; border: none; border-radius: 7px; height: 14px;
                            text-align: center; font-weight: 700; color: {t['text']}; }}
            QProgressBar::chunk {{ background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
                                   stop:0 {t['primary']}, stop:1 {t['primary2']}); border-radius: 7px; }}
        """)
        if hasattr(self, "_auth_switch"):
            self._set_auth_page(self.auth_tabs.currentIndex())
        if hasattr(self, "theme_btn"):
            self.theme_btn.setText(name)
        if hasattr(self, "logo_label"):
            self.logo_label.setPixmap(logo_pixmap(t["primary"]))
            self.login_logo.setPixmap(logo_pixmap(t["primary"], 44))
        for b in self.findChildren(QPushButton):
            if b.property("orbit_icon"):
                refresh_button_icon(b)
        self._refresh_bell()
        self._style_account_btn()
        if hasattr(self, "nav_buttons"):
            self._refresh_nav_icons()
        self._refresh_theme_widgets(t, light_sidebar)

    def _refresh_theme_widgets(self, t, light_sidebar=False):
        """Widgets built once with inline colours follow the theme too."""
        side_text = t["text"] if light_sidebar else "#ffffff"
        if hasattr(self, "brand_name"):
            self.brand_name.setText(
                f'<span style="color:{side_text}">Orbit</span> '
                f'<span style="color:{t["primary2"]}">Browser</span>')
        if hasattr(self, "brand_sub"):
            self.brand_sub.setStyleSheet(
                f"font-size:10px;font-weight:700;letter-spacing:3px;color:{t['side_muted']};background:transparent;")
        if hasattr(self, "how_btn"):
            self.how_btn.setIcon(orbit_icon("play", side_text, 20))
            self.how_btn.setStyleSheet(
                f"QPushButton {{ background: {t['soft'] if light_sidebar else 'rgba(255,255,255,22)'};"
                f" color: {side_text}; font-weight: 800;"
                f" border: 1px solid {t['primary2']}; border-radius: 12px; text-align: left; padding: 10px 14px; }}"
                f"QPushButton:hover {{ background: {t['primary']}; color: white; border: 1px solid {t['primary2']}; }}")
        if hasattr(self, "plan_badge"):
            self.plan_badge.setStyleSheet(
                f"background:{t['primary2']};color:white;border-radius:8px;padding:2px 8px;font-size:10px;font-weight:800;")
        if hasattr(self, "plan_title"):
            self.plan_title.setStyleSheet(
                f"color:{side_text};font-size:14px;font-weight:800;background:transparent;")
        for cap in getattr(self, "usage_caps", []):
            cap.setStyleSheet(
                f"color:{t['side_muted']};font-size:11px;font-weight:700;background:transparent;")
        for val, _m in getattr(self, "usage_rows", {}).values():
            val.setStyleSheet(
                f"color:{side_text};font-size:11px;font-weight:800;background:transparent;")
        if hasattr(self, "user_label"):
            self.user_label.setStyleSheet(
                f"color:{t['side_muted']};font-size:10px;background:transparent;")
        for icon in getattr(self, "stat_icons", []):
            icon.setStyleSheet(
                "background: qlineargradient(x1:0,y1:0,x2:1,y2:1,"
                f" stop:0 {t['primary']}, stop:1 {t['primary2']});border-radius:13px;")
        if hasattr(self, "bulk_status"):
            self.bulk_status.setStyleSheet(
                f"font-weight:800;color:{t['primary']};background:transparent;")
        if hasattr(self, "_search_icon_label"):
            self._search_icon_label.setPixmap(icon_pixmap("search", t["primary"], 20))

    # ---------- login / signup ----------
    def build_login(self):
        # Compact popup-style card centred on the page (not a full-screen form).
        page = QWidget(); outer = QVBoxLayout(page)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.setAlignment(Qt.AlignmentFlag.AlignCenter)
        card = QFrame(); card.setObjectName("loginCard"); card.setFixedWidth(360)
        self._login_card = card
        lay = QVBoxLayout(card); lay.setContentsMargins(24, 18, 24, 16); lay.setSpacing(7)
        self.login_logo = QLabel(); self.login_logo.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.login_logo.setStyleSheet("background:transparent;"); lay.addWidget(self.login_logo)
        title = QLabel("Orbit Browser"); title.setAlignment(Qt.AlignmentFlag.AlignCenter)
        title.setStyleSheet("font-size:22px;font-weight:800;background:transparent;"); lay.addWidget(title)
        sub = QLabel("Sign in to manage your profiles"); sub.setAlignment(Qt.AlignmentFlag.AlignCenter)
        sub.setObjectName("muted"); sub.setStyleSheet("font-size:12px;background:transparent;"); lay.addWidget(sub)

        # Small segmented Sign In / Register switch + stacked forms, so the
        # card stays short on Sign In instead of sizing to the taller form.
        switch = QHBoxLayout(); switch.setSpacing(6); switch.setContentsMargins(0, 4, 0, 2)
        self._auth_switch = []
        for i, label in enumerate(("Sign In", "Register")):
            b = QPushButton(label); b.setCheckable(True); b.setCursor(Qt.CursorShape.PointingHandCursor)
            b.setFixedHeight(32)
            b.clicked.connect(lambda _=False, i=i: self._set_auth_page(i))
            switch.addWidget(b); self._auth_switch.append(b)
        lay.addLayout(switch)
        self.auth_tabs = QStackedWidget(); lay.addWidget(self.auth_tabs)

        def field(label, edit):
            lab = QLabel(label)
            lab.setObjectName("muted"); lab.setStyleSheet("font-size:12px;font-weight:700;background:transparent;")
            edit.setFixedHeight(38)
            edit.setStyleSheet("padding:6px 12px;border-radius:10px;")
            return lab, edit

        signin_page = QWidget(); sf = QVBoxLayout(signin_page)
        sf.setContentsMargins(0, 2, 0, 0); sf.setSpacing(5)
        self.login_email = QLineEdit(); self.login_email.setPlaceholderText("Email address")
        self.login_pass = QLineEdit(); self.login_pass.setPlaceholderText("Password"); self.login_pass.setEchoMode(QLineEdit.EchoMode.Password)
        for lab, edit in (field("Email", self.login_email), field("Password", self.login_pass)):
            sf.addWidget(lab); sf.addWidget(edit)
        signin = btn("Sign In", primary=True, icon="open"); signin.setFixedHeight(40); signin.clicked.connect(self.do_login); sf.addWidget(signin)
        self.login_pass.returnPressed.connect(self.do_login)
        self.auth_tabs.addWidget(signin_page)

        signup_page = QWidget(); uf = QVBoxLayout(signup_page)
        uf.setContentsMargins(0, 2, 0, 0); uf.setSpacing(5)
        self.signup_name = QLineEdit(); self.signup_name.setPlaceholderText("Your name")
        self.signup_email = QLineEdit(); self.signup_email.setPlaceholderText("Email address")
        self.signup_pass = QLineEdit(); self.signup_pass.setPlaceholderText("Create a password"); self.signup_pass.setEchoMode(QLineEdit.EchoMode.Password)
        for lab, edit in (field("Name", self.signup_name), field("Email", self.signup_email),
                          field("Password", self.signup_pass)):
            uf.addWidget(lab); uf.addWidget(edit)
        create = btn("Create Account", primary=True, icon="plus"); create.setFixedHeight(40); create.clicked.connect(self.do_signup); uf.addWidget(create)
        self.signup_pass.returnPressed.connect(self.do_signup)
        self.auth_tabs.addWidget(signup_page)

        note = QLabel("Profiles & cookies stay in your account.")
        note.setAlignment(Qt.AlignmentFlag.AlignCenter)
        note.setObjectName("muted"); note.setStyleSheet("font-size:11px;background:transparent;"); lay.addWidget(note)
        outer.addWidget(card, alignment=Qt.AlignmentFlag.AlignCenter)
        self._set_auth_page(0)
        return page

    def _center_window(self):
        screen = QApplication.primaryScreen()
        if screen:
            geo = screen.availableGeometry()
            self.move(geo.center().x() - self.width() // 2,
                      geo.center().y() - self.height() // 2)

    def _set_maximizable(self, enabled):
        """Login window choti fixed (maximize band), main window maximize/
        resize normal. Flag badalne par Qt window chhupa deta hai, is liye
        visible thi to dobara show karo."""
        flags = self.windowFlags()
        if enabled:
            flags |= Qt.WindowType.WindowMaximizeButtonHint
            flags |= Qt.WindowType.WindowMinimizeButtonHint
        else:
            flags &= ~Qt.WindowType.WindowMaximizeButtonHint
        if flags != self.windowFlags():
            was_visible = self.isVisible()
            self.setWindowFlags(flags)
            if was_visible:
                self.show()

    def _fit_login_window(self):
        """Window hi sirf login/register box jitni — ird gird fazool jagah nahi."""
        if getattr(self, "logged_in", False):
            return
        card = getattr(self, "_login_card", None)
        if card is None or not hasattr(self, "stack"):
            return
        if self.stack.currentWidget() is not self.login_page:
            return
        self._set_maximizable(False)
        if self.isMaximized():
            self.showNormal()
        card.layout().activate()
        height = max(400, min(560, card.sizeHint().height()))
        self.setFixedSize(360, height)
        self._center_window()

    def _fit_main_window(self):
        """Login ke baad main window normal size, maximize/resize chale."""
        # Pehle login wali fixed size poori tarah kholo, PHIR maximize flag
        # lagao — ulta order ho to Windows maximize button greyed rehta hai.
        self.setMaximumSize(16777215, 16777215)
        self.setMinimumSize(960, 620)
        self._set_maximizable(True)
        screen = QApplication.primaryScreen()
        avail = screen.availableGeometry() if screen else None
        if avail:
            self.resize(min(1360, max(960, avail.width() - 24)),
                        min(820, max(620, avail.height() - 24)))
        else:
            self.resize(1180, 760)
        self._center_window()

    def _set_auth_page(self, index):
        self.auth_tabs.setCurrentIndex(index)
        QTimer.singleShot(0, self._fit_login_window)
        for i, b in enumerate(getattr(self, "_auth_switch", [])):
            b.setChecked(i == index)
            t = getattr(self, "theme", {}) or {}
            if i == index:
                b.setStyleSheet("background:qlineargradient(x1:0,y1:0,x2:1,y2:1,stop:0 %s,stop:1 %s);"
                                "color:white;border:none;border-radius:10px;font-weight:800;"
                                % (t.get("primary") or tc("primary"), t.get("primary2") or tc("primary2")))
            else:
                b.setStyleSheet("background:%s;color:%s;border:1px solid %s;"
                                "border-radius:10px;font-weight:700;"
                                % (t.get("chip") or tc("chip"), t.get("muted") or tc("muted"), t.get("line") or tc("line")))

    @staticmethod
    def _hash(password):
        return hashlib.sha256(password.encode("utf-8")).hexdigest()

    def do_signup(self):
        name = self.signup_name.text().strip()
        email = self.signup_email.text().strip().lower()
        password = self.signup_pass.text()
        if not name or "@" not in email or len(password) < 6:
            orbit_warning(self, "Register", "Please enter your name, a valid email and a password of at least 6 characters."); return
        server_note = "Your account is ready."
        try:
            status, resp = server_post("/api/signup", {"name": name, "email": email, "password": password})
            if status == 409:
                orbit_warning(self, "Register", "An account with this email already exists. Please sign in."); return
            if not resp.get("ok"):
                orbit_warning(self, "Register", resp.get("error") or "Registration failed. Please try again."); return
            self.data["server"] = {"url": SERVER_URL, "token": "", "email": email}
        except Exception:
            server_note = "Server could not be reached, so a local account was saved on this PC for now."
            if any(a.get("email", "").lower() == email for a in self.data.get("accounts", [])):
                orbit_warning(self, "Register", "An account with this email already exists. Please sign in."); return
        if not any(a.get("email", "").lower() == email for a in self.data.get("accounts", [])):
            self.data.setdefault("accounts", []).append(
                {"name": name, "email": email, "password_hash": self._hash(password)})
        save_data(self.data)
        self.login_email.setText(email); self.login_pass.setText("")
        self.auth_tabs.setCurrentIndex(0)
        orbit_message(self, "Welcome to Orbit Browser", f"Welcome, {name}. {server_note} Please sign in to continue.", kind="success", primary_text="Sign In")

    # ---------- persistent sign-in ----------
    def _save_session(self, email, name):
        """Sign In par session save karo taake app reopen par signed in rahe.
        Server sync key password se banti hai; usay Windows DPAPI se protect
        karke save karte hain (sirf isi Windows user par khulti hai), taake
        reopen par profile session sync bhi chalta rahe. Password save nahi hota."""
        session = {"signed_in": True, "email": email, "name": name}
        key = getattr(self, "_sync_key", None)
        if key:
            try:
                session["sync_key_dpapi"] = base64.b64encode(_dpapi(key, protect=True)).decode()
            except Exception:
                pass  # DPAPI na mile to bhi signed-in rahega, sirf sync key nahi
        self.data["session"] = session

    def _clear_session(self):
        """Sirf Logout par session clear hota hai."""
        self.data["session"] = {}

    def _restore_session(self):
        """App khulte hi saved session se signed-in state wapas lao.
        Session na ho (kabhi sign in nahi / Logout kar chuka) to False."""
        session = self.data.get("session") or {}
        if not session.get("signed_in"):
            return False
        email = (session.get("email") or "").strip().lower()
        if not email:
            return False
        account = next((a for a in self.data.get("accounts", [])
                        if a.get("email", "").lower() == email), None)
        server_ok = bool(self.server_token()) and email == self.server_email()
        if not account and not server_ok:
            return False
        name = session.get("name") or (account or {}).get("name") or email.split("@")[0]
        self.data["user"] = email
        cu = dict(self.data.get("current_user") or {})
        cu.update({"name": name, "email": email})
        self.data["current_user"] = cu
        self._sync_key = None
        enc = session.get("sync_key_dpapi")
        if enc:
            try:
                key = _dpapi(base64.b64decode(enc), protect=False)
                if len(key) == 32:
                    self._sync_key = key
            except Exception:
                pass
        self.logged_in = True
        if hasattr(self, "user_label"):
            self.user_label.setText(f"{name}\n{email}")
        self._refresh_account_ui()
        self._fit_main_window()
        self.stack.setCurrentWidget(self.app_page)
        self.refresh_all(); self.refresh_storage(); self.update_sync_ui()
        if self.is_server_user():
            def _done(result):
                if result.get("ok"):
                    self.refresh_all(); self.update_sync_ui()
            self._sync_async(lambda: self.sync_down(), _done)
        QTimer.singleShot(400, self.show_welcome_then_engine)
        return True

    def do_login(self):
        email = self.login_email.text().strip().lower()
        password = self.login_pass.text()
        if not email or not password:
            orbit_warning(self, "Sign In", "Please enter your email and password."); return
        account = next((a for a in self.data.get("accounts", []) if a.get("email", "").lower() == email), None)
        name = None
        self._sync_key = None
        if email != "demo@orbit.local":
            try:
                status, resp = server_post("/api/login", {"email": email, "password": password})
                if resp.get("ok"):
                    name = (resp.get("user") or {}).get("name") or email.split("@")[0]
                    self.data["server"] = {"url": SERVER_URL, "token": resp.get("token", ""), "email": email,
                                           "user_id": (resp.get("user") or {}).get("id", ""),
                                           "role": (resp.get("user") or {}).get("role", "")}
                    self._sync_key = derive_sync_key(email, password)
                elif status in (400, 401):
                    orbit_warning(self, "Sign In", "Email or password is incorrect. If you are new, register first."); return
            except Exception:
                pass  # offline: fall back to the local account below
        if name is None:
            if not account or account.get("password_hash") != self._hash(password):
                orbit_warning(self, "Sign In", "Email or password is incorrect. If you are new, register first."); return
            name = account.get("name") or email.split("@")[0]
        self.data["user"] = email
        cu = dict(self.data.get("current_user") or {})
        if cu.get("email", "").lower() != email:
            cu.pop("picture", None)
        cu.update({"name": name, "email": email})
        self.data["current_user"] = cu
        self._save_session(email, name)  # reopen par signed in rahe, Logout tak
        save_data(self.data)
        self.logged_in = True
        self.user_label.setText(f"{name}\n{email}")
        self._refresh_account_ui()
        self._fit_main_window()
        self.stack.setCurrentWidget(self.app_page)
        sync_note = ""
        if self.is_server_user():
            result = self.sync_down()
            if result.get("ok"):
                sync_note = (f"Server sync: {result.get('downloaded', 0)} profile(s) "
                             f"from your account, {result.get('pushed', 0)} saved to server.")
            else:
                sync_note = "Server sync could not finish: " + str(result.get("error") or "")
        self.refresh_all(); self.refresh_storage(); self.update_sync_ui()
        self.show_welcome_then_engine()
        if sync_note:
            QTimer.singleShot(2600, lambda: self.notify(
                "Server sync", sync_note, icon="check", timeout=8000))

    # ---------- top-right notifications ----------
    def make_toast(self, title, body, icon="welcome"):
        toast = QFrame(self.app_page); toast.setObjectName("toast"); toast.setFixedWidth(396)
        shadow = QGraphicsDropShadowEffect(toast)
        shadow.setBlurRadius(34); shadow.setOffset(0, 10)
        _sc = QColor(tc("sidebar")); _sc.setAlpha(66); shadow.setColor(_sc)
        toast.setGraphicsEffect(shadow)
        row = QHBoxLayout(toast); row.setContentsMargins(16, 15, 12, 15); row.setSpacing(13)
        badge = QLabel(); badge.setObjectName("toastIcon")
        badge.setFixedSize(46, 46); badge.setAlignment(Qt.AlignmentFlag.AlignCenter)
        symbols = {"download": "download", "check": "check", "profile": "profiles",
                   "deleted": "trash", "restored": "undo", "extension": "extension",
                   "cache": "cache", "warning": "warning", "team": "team",
                   "group": "group", "proxy": "globe", "logout": "logout"}
        if icon == "warning":
            badge.setStyleSheet("background: qlineargradient(x1:0,y1:0,x2:1,y2:1, stop:0 #f59e0b, stop:1 #f97316);"
                                "color: white; border-radius: 23px;")
            badge.setPixmap(icon_pixmap("warning", "#ffffff", 25))
        elif icon in symbols:
            badge.setPixmap(icon_pixmap(symbols[icon], "#ffffff", 25))
        else:
            badge.setPixmap(logo_pixmap("#ffffff", 34))
        row.addWidget(badge, 0, Qt.AlignmentFlag.AlignTop)
        lay = QVBoxLayout(); lay.setSpacing(5)
        t = QLabel(title); t.setObjectName("toastTitle"); t.setWordWrap(True); lay.addWidget(t)
        b = QLabel(body); b.setObjectName("toastBody"); b.setWordWrap(True); lay.addWidget(b)
        row.addLayout(lay, 1)
        close = QPushButton("\u00d7"); close.setObjectName("toastClose"); close.setFixedSize(24, 24)
        close.setCursor(Qt.CursorShape.PointingHandCursor)
        close.clicked.connect(lambda: self.dismiss_toast(toast))
        row.addWidget(close, 0, Qt.AlignmentFlag.AlignTop)
        toast.hide(); return toast, lay

    def position_toast(self, toast):
        self.show_toast(toast)

    def show_toast(self, toast, timeout=0):
        """Stack notifications top-right, newest below, auto-hide after timeout ms."""
        if not hasattr(self, "_toasts"):
            self._toasts = []
        if toast not in self._toasts:
            self._toasts.append(toast)
        toast.adjustSize(); toast.show(); toast.raise_()
        self._layout_toasts()
        if timeout:
            QTimer.singleShot(timeout, lambda t=toast: self.dismiss_toast(t))

    def dismiss_toast(self, toast):
        toast.hide()
        if hasattr(self, "_toasts") and toast in self._toasts:
            self._toasts.remove(toast)
        self._layout_toasts()

    def _layout_toasts(self):
        if not hasattr(self, "_toasts"):
            return
        self._toasts = [t for t in self._toasts if t.isVisible()]
        y = 86  # below top bar: never cover account Logout
        for toast in self._toasts:
            toast.adjustSize()
            toast.move(max(12, self.app_page.width() - toast.width() - 22), y)
            toast.raise_()
            y += toast.height() + 12

    # ---------- notifications bell (ON/OFF) ----------
    def notifications_on(self):
        return bool(self.data.get("settings", {}).get("notifications", True))

    def _refresh_bell(self):
        bell = getattr(self, "bell_btn", None)
        if bell is None:
            return
        t = getattr(self, "theme", None) or _CURRENT_THEME
        on = self.notifications_on()
        if bell.isChecked() != on:
            bell.blockSignals(True); bell.setChecked(on); bell.blockSignals(False)
        if on:
            bell.setIcon(orbit_icon("bell", "#ffffff", 20))
            bell.setStyleSheet(
                "QPushButton { background: qlineargradient(x1:0,y1:0,x2:1,y2:1,"
                f" stop:0 {t.get('primary') or tc('primary')}, stop:1 {t.get('primary2') or tc('primary2')});"
                " border: 1px solid transparent; border-radius: 21px; padding: 0px; }"
                "QPushButton:hover { border: 2px solid " + (t.get('primary2') or tc('primary2')) + "; }"
                "QPushButton:pressed { padding: 0px; }")
            bell.setToolTip("Notifications ON — click to turn off")
        else:
            bell.setIcon(orbit_icon("bell-off", "#94a3b8", 20))
            bell.setStyleSheet(
                "QPushButton { background: #eef0f4; border: 1px solid #d7dbe3;"
                " border-radius: 21px; padding: 0px; }"
                "QPushButton:hover { background: #e2e6ee; border-color: #b8c0cf; }"
                "QPushButton:pressed { padding: 0px; }")
            bell.setToolTip("Notifications OFF — click to turn on")
        bell.setIconSize(QSize(20, 20))

    def toggle_notifications(self, checked):
        """Bell click: notifications on/off, har click par flip, state save."""
        self.data.setdefault("settings", {})["notifications"] = bool(checked)
        save_data(self.data)
        cb = getattr(self, "notify_cb", None)
        if cb is not None and cb.isChecked() != bool(checked):
            cb.blockSignals(True); cb.setChecked(bool(checked)); cb.blockSignals(False)
        self._refresh_bell()
        if checked:
            self.notify("Notifications on",
                        "Orbit Browser notifications are on again.", icon="bell")
        else:
            for toast in list(getattr(self, "_toasts", [])):
                self.dismiss_toast(toast)

    def _style_account_btn(self, menu_open=False):
        btn_w = getattr(self, "account_btn", None)
        if btn_w is None:
            return
        t = getattr(self, "theme", None) or _CURRENT_THEME
        primary = t.get('primary') or tc('primary'); primary2 = t.get('primary2') or tc('primary2')
        soft = t.get('soft') or tc('soft'); chip = t.get('chip') or tc('chip')
        line = t.get('line') or tc('line'); muted = t.get('muted') or tc('muted')
        if menu_open:
            # Open state: soft violet bhara hua + violet border, text dark
            # saaf parha jaye (hover par bhi yahi rahe, white-on-light na ho).
            bg = (f"qlineargradient(x1:0,y1:0,x2:1,y2:1, stop:0 {chip}, stop:1 {soft})")
            border = primary
        else:
            bg = f"qlineargradient(x1:0,y1:0,x2:0,y2:1, stop:0 #ffffff, stop:1 {soft})"
            border = line
        btn_w.setStyleSheet(
            f"QPushButton {{ background: {bg}; border: 1px solid {border};"
            " border-radius: 16px; padding: 0px; text-align: left; }"
            f"QPushButton:hover {{ background: {bg}; border: 1px solid {primary}; }}"
            f"QPushButton:pressed {{ background: {chip}; padding: 0px; }}")
        name_col = t.get('text') or tc('text')
        sub_col = muted
        if hasattr(self, "top_user"):
            self.top_user.setStyleSheet(
                f"font-size:13px;font-weight:800;color:{name_col};background:transparent;")
        if hasattr(self, "top_user_sub"):
            self.top_user_sub.setStyleSheet(
                f"font-size:11px;font-weight:700;color:{sub_col};background:transparent;")
        if hasattr(self, "account_chev"):
            self.account_chev.setText("▴" if menu_open else "▾")
            chev_bg = primary if menu_open else soft
            chev_col = "#ffffff" if menu_open else primary
            self.account_chev.setStyleSheet(
                f"font-size:14px;font-weight:800;color:{chev_col};"
                f"background:{chev_bg};border-radius:12px;")

    def windows_notify(self, title, body, icon="check", timeout=6500):
        """Same notification in the Windows notification area (toast),
        unless turned off in Settings > Notifications."""
        if not self.notifications_on():
            return
        if not self.data.get("settings", {}).get("windows_notifications", True):
            return
        # WinRT toast with our AppUserModelID: header par sirf
        # "Orbit Browser" naam/icon aata hai, backend (Python) nahi.
        # Verified on PC: Get-StartApps "Orbit Browser -> OrbitBrowser.App"
        # aur toast screenshot header Orbit Browser.
        if sys.platform.startswith("win"):
            try:
                import xml.sax.saxutils as _xml
                ensure_windows_toast_branding()
                toast_xml = (
                    '<toast><visual><binding template="ToastGeneric">'
                    f"<text>{_xml.escape(str(title))}</text>"
                    f"<text>{_xml.escape(str(body))}</text>"
                    "</binding></visual></toast>")
                ps = (
                    "[Windows.UI.Notifications.ToastNotificationManager, "
                    "Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null; "
                    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, "
                    "ContentType=WindowsRuntime] | Out-Null; "
                    "$x=New-Object Windows.Data.Xml.Dom.XmlDocument; "
                    f"$x.LoadXml('{toast_xml.replace(chr(39), chr(39)+chr(39))}'); "
                    "$t=New-Object Windows.UI.Notifications.ToastNotification $x; "
                    "[Windows.UI.Notifications.ToastNotificationManager]::"
                    "CreateToastNotifier('OrbitBrowser.App').Show($t)")
                subprocess.Popen(
                    ["powershell", "-NoProfile", "-WindowStyle", "Hidden",
                     "-ExecutionPolicy", "Bypass", "-Command", ps],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                return
            except Exception:
                pass  # tray fallback neeche hai
        tray = getattr(self, "tray", None)
        if tray is None or not QSystemTrayIcon.isSystemTrayAvailable():
            return
        if not tray.isVisible():
            tray.show()
        kind = (QSystemTrayIcon.MessageIcon.Warning if icon == "warning"
                else QSystemTrayIcon.MessageIcon.Information)
        tray.showMessage(title, body, kind, max(3000, int(timeout)))

    def notify(self, title, body, icon="check", timeout=4800, force=False):
        """Right-time notification, top-right corner, demo-style card,
        plus the same notification in Windows. Bell OFF ho to kuch nahi
        aata (force sirf Settings ke test button ke liye hai)."""
        if not getattr(self, "logged_in", False):
            return
        if not force and not self.notifications_on():
            return
        toast, _ = self.make_toast(title, body, icon=icon)
        self.show_toast(toast, timeout=timeout)
        self.windows_notify(title, body, icon=icon, timeout=max(timeout, 6500))

    # ---------- Cloudflare server sync ----------
    def server_token(self):
        return (self.data.get("server") or {}).get("token") or ""

    def server_email(self):
        return (self.data.get("server") or {}).get("email") or ""

    def is_server_user(self):
        email = (self.data.get("current_user") or {}).get("email") or ""
        return bool(self.server_token()) and email == self.server_email() \
            and email != "demo@orbit.local"

    def _sync_async(self, fn, done=None):
        """Run a sync call off the UI thread; done(result) runs on the UI thread."""
        import threading
        box = {}
        def work():
            try:
                box["result"] = fn()
            except Exception as e:
                box["result"] = {"ok": False, "error": str(e)}
            box["done"] = True
        threading.Thread(target=work, daemon=True).start()
        timer = QTimer(self)
        def check():
            if box.get("done"):
                timer.stop()
                if done:
                    done(box.get("result") or {})
        timer.timeout.connect(check)
        timer.start(400)

    def _own_profile(self, p):
        me = (self.data.get("server") or {}).get("user_id") or ""
        owner = p.get("server_user_id") or ""
        email = p.get("owner_email") or ""
        return (not owner and email in ("", self.server_email())) or (me and owner == me)

    def sync_up(self, profiles=None, force_empty_ids=()):
        """Push profile settings (+ encrypted session when present) to server."""
        if not self.is_server_user():
            return {"ok": False, "error": "not signed in to server"}
        if profiles is None:
            profiles = [p for p in self.data["profiles"] if self._own_profile(p)]
        else:
            profiles = [p for p in profiles if self._own_profile(p)]
        if not profiles:
            return {"ok": True, "saved": 0}
        batch, settings_only = [], []
        for p in profiles:
            blob = read_session_enc(p["id"])
            def _ms(v):
                try: return int(v or 0)
                except (TypeError, ValueError): return 0
            cleared = p["id"] in force_empty_ids or (
                _ms(p.get("logged_out_at")) > 0
                and _ms(p.get("logged_out_at")) >= _ms(p.get("session_saved_at")))
            if blob and blob.get("enc") and not cleared:
                cookies = {"v": 1, "saved_at": int(blob.get("saved_at") or 0), "enc": blob["enc"]}
                batch.append({"id": p["id"], "name": p["name"],
                              "data": public_profile_data(p), "cookies": cookies})
            elif cleared or not p.get("server_user_id"):
                batch.append({"id": p["id"], "name": p["name"],
                              "data": public_profile_data(p), "cookies": []})
            else:
                settings_only.append(p)  # never wipe a server session we cannot see
        saved = 0
        if batch:
            status, resp = server_request("PUT", "/api/sync", {"profiles": batch},
                                          token=self.server_token())
            if not resp.get("ok"):
                return {"ok": False, "error": resp.get("error") or f"sync failed ({status})",
                        "code": resp.get("code")}
            saved += int(resp.get("saved") or 0)
        for p in settings_only:
            status, resp = server_request(
                "PUT", f"/api/profiles/{p['id']}",
                {"name": p["name"], "data": public_profile_data(p)},
                token=self.server_token())
            if resp.get("ok"):
                saved += 1
        me = (self.data.get("server") or {}).get("user_id") or ""
        for p in profiles:
            p["owner_email"] = self.server_email()
            if me:
                p["server_user_id"] = me
            p["synced_at"] = int(time.time() * 1000)
        self.data["server"]["last_sync"] = now()
        save_data(self.data)
        self.update_sync_ui()
        return {"ok": True, "saved": saved}

    def sync_down(self):
        """Login par server se profiles lao, local unsynced profiles upar bhejo."""
        if not self.is_server_user():
            return {"ok": False, "error": "not signed in to server"}
        status, me_resp = server_request("GET", "/api/me", token=self.server_token())
        if me_resp.get("ok"):
            srv = self.data.setdefault("server", {})
            srv["user_id"] = (me_resp.get("user") or {}).get("id") or srv.get("user_id", "")
            srv["role"] = (me_resp.get("user") or {}).get("role") or ""
            srv["plan"] = me_resp.get("plan") or "free"
            srv["limits"] = me_resp.get("limits") or {}
            srv["usage"] = me_resp.get("usage") or {}
        status, resp = server_request("GET", "/api/sync", token=self.server_token())
        if not resp.get("ok"):
            return {"ok": False, "error": resp.get("error") or f"sync failed ({status})"}
        server_profiles = resp.get("profiles") or []
        local_by_id = {p["id"]: p for p in self.data["profiles"]}
        key = getattr(self, "_sync_key", None)
        downloaded = 0
        for sp in server_profiles:
            data = dict(sp.get("data") or {})
            data["id"] = sp["id"]; data["name"] = sp.get("name") or data.get("name") or "Profile"
            data["server_user_id"] = sp.get("user_id") or ""
            data.setdefault("status", "Ready")
            if data["status"] == "Running":
                data["status"] = "Ready"
            local = local_by_id.get(sp["id"])
            if local is not None:
                for k in SENSITIVE_FIELDS:
                    if local.get(k) and not data.get(k):
                        data[k] = local[k]
                if isinstance(local.get("proxy_detail"), dict) and isinstance(data.get("proxy_detail"), dict):
                    if local["proxy_detail"].get("password"):
                        data["proxy_detail"]["password"] = local["proxy_detail"]["password"]
                local.update(data)
                profile = local
            else:
                for k in SENSITIVE_FIELDS:
                    data.setdefault(k, "")
                self.data["profiles"].append(data)
                profile = data
            profile["owner_email"] = self.server_email() \
                if profile.get("server_user_id") == (self.data.get("server") or {}).get("user_id") \
                else profile.get("owner_email", "")
            cookies = sp.get("cookies")
            if isinstance(cookies, dict) and cookies.get("enc"):
                local_blob = read_session_enc(profile["id"])
                if not local_blob or int(cookies.get("saved_at") or 0) > int(local_blob.get("saved_at") or 0):
                    session_enc_path(profile["id"]).parent.mkdir(parents=True, exist_ok=True)
                    session_enc_path(profile["id"]).write_text(json.dumps(cookies), encoding="utf-8")
                    profile["session_saved_at"] = int(cookies.get("saved_at") or 0)
            downloaded += 1
        # Team members server se
        try:
            _s, team_resp = server_request("GET", "/api/team/members", token=self.server_token())
            if team_resp.get("ok") and team_resp.get("members"):
                self.data["team"] = [{"name": m.get("name", ""), "email": m.get("email", ""),
                                       "role": (m.get("role") or "member").title()}
                                      for m in team_resp["members"]]
        except Exception:
            pass
        self.data["server"]["last_sync"] = now()
        save_data(self.data)
        # Local profiles jo server par nahi hain (pehli login / nayi) upar bhejo.
        server_ids = {sp["id"] for sp in server_profiles}
        to_push = [p for p in self.data["profiles"]
                   if p["id"] not in server_ids and self._own_profile(p)]
        pushed = 0
        if to_push:
            up = self.sync_up(to_push)
            pushed = int(up.get("saved") or 0) if up.get("ok") else 0
        self.update_sync_ui()
        return {"ok": True, "downloaded": downloaded, "pushed": pushed}

    def sync_delete(self, profile):
        if not self.is_server_user() or not self._own_profile(profile):
            return {"ok": True, "saved": 0}
        status, resp = server_request("DELETE", f"/api/profiles/{profile['id']}",
                                      token=self.server_token())
        return {"ok": bool(resp.get("ok")) or status == 404}

    def server_open_count(self, profile):
        """Profile open server par gino. Limit full ho to (False, resp)."""
        if not self.is_server_user() or not self._own_profile(profile):
            return True, {}
        if not profile.get("server_user_id"):
            self.sync_up([profile])
        status, resp = server_request("POST", f"/api/profiles/{profile['id']}/open", {},
                                      token=self.server_token(), timeout=8)
        if resp.get("ok"):
            usage = self.data.setdefault("server", {}).setdefault("usage", {})
            usage["opens_today"] = resp.get("opens_today", usage.get("opens_today", 0))
            if resp.get("limits"):
                self.data["server"]["limits"] = resp["limits"]
            save_data(self.data)
            return True, resp
        if status == 403:
            return False, resp
        return True, resp  # server unreachable: local open band nahi karna

    def update_sync_ui(self):
        label = getattr(self, "sync_status_label", None)
        if label is None:
            return
        srv = self.data.get("server") or {}
        if self.is_server_user():
            plan = (srv.get("plan") or "free").title()
            last = srv.get("last_sync") or "—"
            label.setText(f"Server sync is ON — {self.server_email()} · {plan} plan · "
                          f"last synced {last}. Profiles download on sign-in; settings and "
                          f"encrypted session save automatically in the background on create, edit, close and delete. No Sync button is needed.")
        else:
            label.setText("Server sync is OFF — sign in with your Orbit Browser account "
                          "(not the offline demo) and profiles will sync with the server.")

    def today_usage(self):
        """24-hour limit window: counters reset 24 hours after the window
        started (not at midnight). Owner/admin limits are unlimited."""
        usage = self.data.setdefault("usage", {"date": "", "opens": 0, "new": 0})
        now_ts = int(time.time())
        start = usage.get("window_start") or 0
        try:
            start = int(start)
        except (TypeError, ValueError):
            start = 0
        if not start:
            # Purana data (window_start nahi tha): counts WAISE HI rakho,
            # sirf 24-hour window ab se shuru karo. Reset karne se aaj ke
            # openings ghayab ho jate thay (10 -> 0 wali ghalti).
            usage["window_start"] = now_ts
            usage.setdefault("date", datetime.now().strftime("%Y-%m-%d"))
            usage["opens"] = int(usage.get("opens", 0) or 0)
            usage["new"] = int(usage.get("new", 0) or 0)
            save_data(self.data)
        elif now_ts - start >= 24 * 3600:
            usage.update({"date": datetime.now().strftime("%Y-%m-%d"),
                          "window_start": now_ts, "opens": 0, "new": 0})
            save_data(self.data)
        return usage

    def usage_reset_hours_left(self):
        usage = self.today_usage()
        start = int(usage.get("window_start") or int(time.time()))
        left = 24 * 3600 - (int(time.time()) - start)
        return max(0, round(left / 3600, 1))

    def bump_usage(self, key):
        usage = self.today_usage()
        usage[key] = int(usage.get(key, 0)) + 1
        save_data(self.data)
        self.refresh_usage()
        return usage[key]

    def plan_limits(self):
        """Plan limits. Free = 5 profiles / 20 openings / 5 new per day. Custom limits can override in data.json;
        -1 means unlimited (owner)."""
        limits = {"profiles": 5, "opens": 20, "new": 5}
        srv_limits = (self.data.get("server") or {}).get("limits") or {}
        if self.is_server_user() and srv_limits:
            return {"profiles": int(srv_limits.get("profiles", 5)),
                    "opens": int(srv_limits.get("opens_per_day", 20)),
                    "new": int(srv_limits.get("new_per_day", 5))}
        saved = self.data.get("limits") or {}
        for key in limits:
            try:
                limits[key] = int(saved.get(key, limits[key]))
            except (TypeError, ValueError):
                pass
        return limits

    def refresh_usage(self):
        if hasattr(self, "plan_badge"):
            plan = ((self.data.get("server") or {}).get("plan") or "free")
            self.plan_badge.setText(str(plan).upper())
        if not hasattr(self, "usage_rows"):
            return
        usage = self.today_usage(); limits = self.plan_limits()
        values = {"profiles": (len(self.data["profiles"]), limits["profiles"]),
                  "opens": (int(usage.get("opens", 0)), limits["opens"]),
                  "new": (int(usage.get("new", 0)), limits["new"])}
        for key, (used, limit) in values.items():
            label, meter = self.usage_rows[key]
            if limit < 0:
                label.setText(f"{used} of Unlimited")
                meter.setRange(0, 1); meter.setValue(0)
                meter.setStyleSheet(
                    "QProgressBar { background: rgba(255,255,255,36); border: none; border-radius: 3px; }"
                    f"QProgressBar::chunk {{ background: {tc('primary2')}; border-radius: 3px; }}")
                continue
            label.setText(f"{used} of {limit}")
            meter.setRange(0, max(limit, 1)); meter.setValue(min(used, limit))
            warn = limit > 0 and used >= limit * 0.9
            meter.setStyleSheet(
                "QProgressBar { background: rgba(255,255,255,36); border: none; border-radius: 3px; }"
                f"QProgressBar::chunk {{ background: {'#f59e0b' if warn else tc('primary2')}; border-radius: 3px; }}")

    def show_upgrade_form(self):
        """Upgrade Plan form app ke andar hi khulta hai (bahar website nahi)."""
        dlg = UpgradePlanDialog(self)
        dlg.exec()
        # Approval ke baad plan server se refresh ho jaye:
        if self.is_server_user():
            self._sync_async(lambda: self.sync_down(),
                             lambda _r: (self.refresh_usage(), self.refresh_all()))

    def show_upgrade_popup(self, limit_key, used, limit):
        """Demo-style Upgrade popup shown the moment a limit is full and the
        user tries to create or open a profile. Names the exact limit."""
        names = {"profiles": ("Profile limit reached", "profiles"),
                 "new": ("Daily new profile limit reached", "new profiles today"),
                 "opens": ("Daily openings limit reached", "profile openings today")}
        title, what = names.get(limit_key, ("Limit reached", "profiles"))
        self.windows_notify(title,
                            f"You have used {used} of {limit} {what} on the free plan. "
                            "Upgrade your plan for more.", icon="warning", timeout=8000)
        t = getattr(self, "theme", THEMES["Violet Orbit"])
        dlg = QDialog(self); dlg.setWindowTitle("Upgrade Plan")
        dlg.setModal(True); dlg.setFixedWidth(440)
        dlg.setStyleSheet(f"QDialog {{ background: {t.get('card', '#ffffff')}; }}")
        root = QVBoxLayout(dlg); root.setContentsMargins(0, 0, 0, 0); root.setSpacing(0)
        head = QFrame()
        head.setStyleSheet(
            "QFrame { background: qlineargradient(x1:0, y1:0, x2:1, y2:1,"
            f" stop:0 {t.get('sidebar') or tc('sidebar')}, stop:1 {t.get('primary') or tc('primary')});"
            " border: none; }")
        hl = QVBoxLayout(head); hl.setContentsMargins(26, 22, 26, 20); hl.setSpacing(6)
        badge = QLabel("FREE PLAN LIMIT")
        badge.setStyleSheet(f"color:{t['primary2']};font-size:10px;font-weight:800;letter-spacing:2px;background:transparent;")
        hl.addWidget(badge)
        ht = QLabel(title)
        ht.setStyleSheet("color:white;font-size:22px;font-weight:800;background:transparent;")
        ht.setWordWrap(True); hl.addWidget(ht)
        hs = QLabel(f"You have used {used} of {limit} {what} on the free plan.")
        hs.setStyleSheet(f"color:{t['side_muted']};font-size:13px;font-weight:600;background:transparent;")
        hs.setWordWrap(True); hl.addWidget(hs)
        root.addWidget(head)
        body = QVBoxLayout(); body.setContentsMargins(26, 20, 26, 24); body.setSpacing(12)
        meter = QProgressBar(); meter.setRange(0, max(limit, 1)); meter.setValue(min(used, limit))
        meter.setFormat(f"{used} of {limit} {what} used"); meter.setFixedHeight(22)
        meter.setStyleSheet(
            f"QProgressBar {{ background: {t['soft']}; border: none; border-radius: 11px;"
            f" text-align: center; font-weight: 800; color: {t['deep']}; }}"
            "QProgressBar::chunk { background: qlineargradient(x1:0, y1:0, x2:1, y2:0,"
            " stop:0 #f59e0b, stop:1 #f97316); border-radius: 11px; }")
        body.addWidget(meter)
        info = QLabel("Upgrade your plan for more profiles, more new profiles per day "
                      "and more openings per day. Your profiles and cookies stay saved "
                      "in your account — nothing is lost.")
        info.setWordWrap(True)
        info.setStyleSheet(f"color:{t.get('muted') or tc('muted')};font-size:13px;font-weight:600;background:transparent;")
        body.addWidget(info)
        plans = QLabel("Starter $7 · Pro $15 · Business $29 · Custom — higher limits on every plan.")
        plans.setWordWrap(True)
        plans.setStyleSheet(f"color:{t.get('text') or tc('text')};font-size:12px;font-weight:800;background:transparent;")
        body.addWidget(plans)
        row = QHBoxLayout(); row.setSpacing(10)
        later = btn("Maybe Later"); later.setMinimumHeight(44)
        later.clicked.connect(dlg.reject)
        upgrade = btn("Upgrade Plan", primary=True, icon="upgrade"); upgrade.setMinimumHeight(44)
        upgrade.clicked.connect(dlg.accept)
        row.addWidget(later); row.addWidget(upgrade, 1)
        body.addLayout(row)
        root.addLayout(body)
        if dlg.exec() == QDialog.DialogCode.Accepted:
            self.show_upgrade_form()

    def check_profile_limit(self):
        n = len(self.data["profiles"]); limit = self.plan_limits()["profiles"]
        if limit < 0:
            return
        if n >= limit:
            self.notify("Profile limit reached",
                        f"{n} of {limit} free profiles used. Upgrade your plan to create more profiles.",
                        icon="warning", timeout=7000)
        elif limit > 0 and n >= limit * 0.9:
            self.notify("Profile limit almost full",
                        f"{n} of {limit} free profiles used. Only {limit - n} free profile(s) left.",
                        icon="warning", timeout=7000)

    def show_welcome_then_engine(self):
        if not self.notifications_on():
            QTimer.singleShot(5600, self.check_profile_limit)
            return
        name = (self.data.get("current_user") or {}).get("name") or "User"
        if hasattr(self, "welcome_toast"): self.welcome_toast.hide()
        if hasattr(self, "engine_toast"): self.engine_toast.hide()
        self.welcome_toast, _ = self.make_toast(
            f"Welcome, {name}", "Welcome to Orbit Browser. Good to see you here.", icon="welcome")
        self.show_toast(self.welcome_toast, timeout=6000)
        self.windows_notify(f"Welcome, {name}",
                            "Welcome to Orbit Browser. Good to see you here.", icon="welcome")
        QTimer.singleShot(1400, self.show_engine_toast)
        QTimer.singleShot(5600, self.check_profile_limit)

    def show_engine_toast(self):
        # Glitch fix: the download notification must appear on sign-in until
        # the actual engine is downloaded/installed. "flow_complete_preview"
        # is only the preview flow, the engine is not joined yet, so it must
        # NOT suppress this notification. It stacks below Welcome.
        if not self.notifications_on():
            return  # bell OFF: user ne notifications band ki hain
        if engine_installed():
            return  # actual engine installed: no download notification needed
        self.engine_toast, lay = self.make_toast(
            "Download engine to start",
            "Download the Orbit Browser engine to get started.", icon="download")
        row = QHBoxLayout(); row.setSpacing(9)
        download = btn("Download", primary=True, icon="download"); download.clicked.connect(self.start_engine_download)
        later = btn("Later"); later.clicked.connect(lambda: self.dismiss_toast(self.engine_toast))
        row.addWidget(download); row.addWidget(later); row.addStretch(); lay.addLayout(row)
        self.show_toast(self.engine_toast, timeout=30000)
        self.windows_notify("Download engine to start",
                            "Download the Orbit Browser engine to get started.", icon="download")

    def engine_ready(self):
        return engine_installed()

    def require_engine(self, action="create"):
        if self.engine_ready():
            return True
        go = orbit_message(
            self, "Download Engine First",
            "Please download the browser engine first.\n\n"
            + ("New profiles are created on the Orbit Browser engine after the download is complete."
               if action == "create" else
               "Profiles open on the Orbit Browser engine after the download is complete."),
            kind="warning", primary_text="\u2b07  Download Engine",
            secondary_text="Cancel")
        if go:
            self.start_engine_download()
        return False

    def start_engine_download(self):
        if hasattr(self, "engine_toast"): self.engine_toast.hide()
        self.stack.setCurrentWidget(self.app_page)
        self.show_section(7)  # Settings
        if engine_installed():
            self.data["engine"] = {"status": "installed", "progress": 100}
            save_data(self.data); self.refresh_engine_ui(); return
        if getattr(self, "_engine_state", {}).get("status") == "downloading":
            return
        self._engine_state = {"status": "downloading", "progress": 0, "error": ""}
        self.data["engine"] = {"status": "downloading", "progress": 0}; save_data(self.data)
        self.refresh_engine_ui()
        threading.Thread(target=download_engine, args=(self._engine_state,), daemon=True).start()
        if not hasattr(self, "download_timer"):
            self.download_timer = QTimer(self); self.download_timer.timeout.connect(self.tick_engine_download)
        self.download_timer.start(400)

    def tick_engine_download(self):
        state = getattr(self, "_engine_state", {})
        eng = self.data.setdefault("engine", {"status": "downloading", "progress": 0})
        eng["progress"] = int(state.get("progress", 0))
        if state.get("status") == "installed":
            self.download_timer.stop()
            eng.update(status="installed", progress=100); save_data(self.data)
            self.refresh_engine_ui()
            self.notify("Engine download complete",
                        "Orbit Browser engine is installed. You can now create and open profiles.",
                        icon="check", timeout=9000)
        elif state.get("status") == "error":
            self.download_timer.stop()
            eng.update(status="not_downloaded", progress=0); save_data(self.data)
            self.refresh_engine_ui()
            self.notify("Engine download failed", state.get("error", "Please try again."),
                        icon="warning", timeout=12000)
        else:
            save_data(self.data); self.refresh_engine_ui()


    # ---------- auto-update (server version check -> installer) ----------
    @staticmethod
    def _version_tuple(v):
        out = []
        for part in str(v or "0").split("."):
            digits = "".join(c for c in part if c.isdigit())
            out.append(int(digits or 0))
        return tuple(out)

    def check_for_updates(self, manual=False):
        if getattr(self, "_update_checking", False):
            return
        self._update_checking = True
        state = {"status": "checking", "manual": manual}
        self._update_state = state
        def work():
            try:
                req = urllib.request.Request(APP_VERSION_URL + "?v=" + APP_VERSION,
                    headers={"User-Agent": "OrbitBrowser/" + APP_VERSION})
                with urllib.request.urlopen(req, timeout=20) as r:
                    info = json.loads(r.read().decode("utf-8") or "{}")
                latest = str(info.get("latest_version") or info.get("version") or "")
                if latest and self._version_tuple(latest) > self._version_tuple(APP_VERSION) \
                        and info.get("download_url"):
                    state.update(status="available", info=info, latest=latest)
                else:
                    state.update(status="current", info=info)
            except Exception as e:
                state.update(status="error", error=str(e))
        threading.Thread(target=work, daemon=True).start()
        self._update_timer = QTimer(self)
        self._update_timer.timeout.connect(self._tick_update_check)
        self._update_timer.start(400)

    def _tick_update_check(self):
        state = getattr(self, "_update_state", {})
        if state.get("status") == "checking":
            return
        self._update_timer.stop(); self._update_checking = False
        if state.get("status") == "available":
            info, latest = state["info"], state["latest"]
            notes = str(info.get("notes") or "").strip()
            msg = (f"Orbit Browser {latest} is available. You are using {APP_VERSION}.\n\n"
                   + (notes + "\n\n" if notes else "")
                   + "Download and install it now? Your profiles and settings stay safe.")
            if orbit_message(self, "Update available", msg, kind="info",
                             headline=f"Version {latest} is ready",
                             primary_text="Download & Install", secondary_text="Later"):
                self._download_update(info)
        elif state.get("manual"):
            if state.get("status") == "current":
                orbit_info(self, "Orbit Browser is up to date",
                           f"You are using the latest version ({APP_VERSION}).")
            else:
                orbit_warning(self, "Update check failed",
                              "Could not check for updates. Please check your internet and try again.")

    def _download_update(self, info):
        url = str(info.get("download_url") or "")
        if url.startswith("/"):
            url = SERVER_URL + url
        expected = str(info.get("sha256") or "").lower()
        state = {"status": "downloading", "progress": 0}
        self._update_dl_state = state
        toast, lay = self.make_toast("Downloading update", "0%", icon="download")
        self.show_toast(toast, timeout=0)
        self._update_toast = toast
        def work():
            try:
                tmp = USER_DIR / "OrbitBrowser-Setup-update.exe"
                h = hashlib.sha256(); done = 0
                req = urllib.request.Request(url, headers={"User-Agent": "OrbitBrowser/" + APP_VERSION})
                with urllib.request.urlopen(req, timeout=120) as r, open(tmp, "wb") as f:
                    total = int(r.headers.get("Content-Length") or 0)
                    while True:
                        chunk = r.read(1 << 20)
                        if not chunk:
                            break
                        f.write(chunk); h.update(chunk); done += len(chunk)
                        if total:
                            state["progress"] = min(99, done * 100 // total)
                if expected and h.hexdigest().lower() != expected:
                    state.update(status="error", error="Update verification failed. Please try again.")
                    return
                state.update(status="ready", progress=100, path=str(tmp))
            except Exception as e:
                state.update(status="error", error=f"Update download failed: {e}")
        threading.Thread(target=work, daemon=True).start()
        self._update_dl_timer = QTimer(self)
        self._update_dl_timer.timeout.connect(self._tick_update_download)
        self._update_dl_timer.start(400)

    def _tick_update_download(self):
        state = getattr(self, "_update_dl_state", {})
        toast = getattr(self, "_update_toast", None)
        if state.get("status") == "downloading":
            if toast is not None:
                for lab in toast.findChildren(QLabel):
                    if lab.objectName() == "toastBody":
                        lab.setText(f"{int(state.get('progress', 0))}% downloaded")
            return
        self._update_dl_timer.stop()
        if toast is not None:
            self.dismiss_toast(toast)
        if state.get("status") == "ready":
            self.notify("Update ready", "Installing the new version. Orbit Browser will reopen.",
                        icon="check", timeout=8000)
            try:
                subprocess.Popen([state["path"], "/SILENT", "/SUPPRESSMSGBOXES",
                                  "/NORESTART", "/CLOSEAPPLICATIONS"],
                                 creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
            except OSError as e:
                orbit_warning(self, "Update failed", f"Could not start the installer: {e}")
                return
            QTimer.singleShot(1200, QApplication.quit)
        else:
            orbit_warning(self, "Update failed", state.get("error", "Please try again."))

    def refresh_engine_ui(self):
        if not hasattr(self, "engine_status_label"): return
        eng = self.data.get("engine") or {}
        status, progress = eng.get("status", "not_downloaded"), int(eng.get("progress", 0))
        self.engine_progress.setValue(progress)
        self.engine_progress.setFormat(f"{progress}%")
        if engine_installed():
            self.engine_progress.setValue(100); self.engine_progress.setFormat("100%")
            self.engine_status_label.setText(f"Orbit Browser engine installed — version {ENGINE_VERSION}")
            self.engine_download_btn.setText("Engine Installed"); self.engine_download_btn.setEnabled(False)
            self.engine_note_label.setText("Profiles are created and opened on this engine. Cookies and profile settings stay saved; browser cache is deleted on close.")
        elif status == "downloading":
            self.engine_status_label.setText("Downloading Orbit Browser engine…")
            self.engine_download_btn.setText("Downloading…"); self.engine_download_btn.setEnabled(False)
            self.engine_note_label.setText("Please wait. The engine is downloading and will be verified before it is installed.")
        else:
            self.engine_status_label.setText("Browser engine is not downloaded yet.")
            self.engine_download_btn.setText("Download Engine"); self.engine_download_btn.setEnabled(True)
            self.engine_note_label.setText("Download the engine to start. After the download, new profiles will be created and opened on this engine.")

    # ---------- app shell ----------
    def build_app(self):
        page = QWidget(); root = QHBoxLayout(page); root.setContentsMargins(0,0,0,0); root.setSpacing(0)
        side = QFrame(); side.setObjectName("sidebar"); side.setFixedWidth(246)
        sl = QVBoxLayout(side); sl.setContentsMargins(14, 16, 14, 14); sl.setSpacing(3)
        brand = QHBoxLayout(); brand.setSpacing(11)
        self.logo_label = QLabel(); brand.addWidget(self.logo_label)
        bt = QVBoxLayout(); bt.setSpacing(1)
        bn = QLabel("Orbit Browser"); self.brand_name = bn
        bn.setStyleSheet("font-size:18px;font-weight:800;background:transparent;")
        bs = QLabel("TEAM EDITION"); self.brand_sub = bs
        bs.setStyleSheet("font-size:10px;font-weight:700;letter-spacing:3px;background:transparent;")
        bt.addWidget(bn); bt.addWidget(bs); brand.addLayout(bt); brand.addStretch()
        sl.addLayout(brand); sl.addSpacing(10)
        self.sections = ["Profile List", "Profile Group", "Tag Management", "Recycle Bin",
                         "Proxy Resources", "Extension Management", "Team Management", "Settings"]
        self.section_subs = ["All browser profiles in your workspace", "Organise profiles into groups",
                             "Label profiles with tags", "Deleted profiles and restore",
                             "Saved proxies for your profiles", "Extensions assigned to profiles",
                             "Team members and roles", "Appearance, storage and engine"]
        self.nav_icons = ["profiles", "group", "tag", "recycle",
                          "proxy", "extension", "team", "settings"]
        self.nav_buttons = []
        groups = [(0, "BROWSER PROFILE", [0,1,2,3]), (1, "RESOURCES", [4,5]), (2, "WORKSPACE", [6,7])]
        for _, label, idxs in groups:
            lab = QLabel(label); lab.setObjectName("navSection")
            lab.setContentsMargins(14, 11, 0, 5); sl.addWidget(lab)
            for i in idxs:
                b = QPushButton(self.sections[i])
                b.setObjectName("navBtn"); b.setMinimumHeight(38)
                b.setIconSize(QSize(20, 20))
                b.clicked.connect(lambda _=False, i=i: self.show_section(i))
                sl.addWidget(b); self.nav_buttons.append((i, b))
        # How to Use: below the whole sidebar menu, above the plan card
        sl.addSpacing(9)
        how = QPushButton("How to Use"); self.how_btn = how
        how.setIconSize(QSize(20, 20))
        how.setObjectName("navBtn"); how.setMinimumHeight(42)
        how.clicked.connect(self.show_how_to_use)
        sl.addWidget(how); sl.addSpacing(9)
        sl.addStretch()
        plan = QFrame(); plan.setObjectName("planCard"); self.plan_card = plan
        pl = QVBoxLayout(plan); pl.setContentsMargins(13,9,13,9); pl.setSpacing(4)
        pt_row = QHBoxLayout(); pt_row.setSpacing(8)
        pt = QLabel("Team Plan"); self.plan_title = pt; pt.setStyleSheet("font-size:14px;font-weight:800;background:transparent;")
        free_badge = QLabel("FREE"); free_badge.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.plan_badge = free_badge
        free_badge.setStyleSheet("color:white;border-radius:8px;padding:2px 8px;font-size:10px;font-weight:800;")
        pt_row.addWidget(pt); pt_row.addStretch(); pt_row.addWidget(free_badge); pl.addLayout(pt_row)
        self.usage_rows = {}; self.usage_caps = []; self.usage_meters = []
        for key, caption in [("profiles", "Profiles"), ("opens", "Openings today"), ("new", "New today")]:
            row = QHBoxLayout(); row.setSpacing(8)
            cap = QLabel(caption)
            cap.setStyleSheet("font-size:11px;font-weight:700;background:transparent;"); self.usage_caps.append(cap)
            val = QLabel("0 of 5")
            val.setStyleSheet("font-size:11px;font-weight:800;background:transparent;")
            row.addWidget(cap); row.addStretch(); row.addWidget(val); pl.addLayout(row)
            meter = QProgressBar(); meter.setTextVisible(False); meter.setFixedHeight(6); self.usage_meters.append(meter)
            pl.addWidget(meter)
            self.usage_rows[key] = (val, meter)
        up = btn("Upgrade Plan", primary=True, icon="upgrade"); up.setMinimumHeight(36); up.clicked.connect(self.show_upgrade_form)
        pl.addWidget(up); sl.addWidget(plan); sl.addSpacing(10)
        self.user_label = QLabel(self.data.get("user") or ""); self.user_label.setStyleSheet("font-size:10px;background:transparent;"); self.user_label.setWordWrap(False); sl.addWidget(self.user_label)
        logout = btn("Logout", danger=True, icon="logout"); logout.setMinimumHeight(40); logout.setToolTip("Log out of your Orbit Browser account"); logout.clicked.connect(self.do_logout); sl.addWidget(logout)
        root.addWidget(side)

        right = QWidget(); rl = QVBoxLayout(right); rl.setContentsMargins(0,0,0,0); rl.setSpacing(0)
        topbar = QFrame(); topbar.setObjectName("topBar")
        top = QHBoxLayout(topbar); top.setContentsMargins(22,13,20,13); top.setSpacing(12)
        tt = QVBoxLayout(); tt.setSpacing(1)
        self.top_title = QLabel("Profile List"); self.top_title.setObjectName("topTitle")
        self.top_sub = QLabel(self.section_subs[0]); self.top_sub.setObjectName("muted"); self.top_sub.setStyleSheet("font-size:12px;font-weight:600;background:transparent;")
        tt.addWidget(self.top_title); tt.addWidget(self.top_sub); top.addLayout(tt)
        top.addSpacing(18)
        # Search sits right after the title (left/center), not squeezed at the far right.
        # Custom search box: icon apni jagah par (left 16px, 18px icon,
        # text se 10px gap) — QLineEdit leading action icon ko border
        # mein ghusa/clip kar deta tha, is liye frame + label + edit.
        self.search_box = QFrame(); self.search_box.setObjectName("searchBox")
        self.search_box.setProperty("focused", False)
        self.search_box.setFixedHeight(50)
        self.search_box.setMinimumWidth(212); self.search_box.setMaximumWidth(380)
        sb_lay = QHBoxLayout(self.search_box)
        sb_lay.setContentsMargins(16, 0, 14, 0); sb_lay.setSpacing(10)
        self._search_icon_label = QLabel(); self._search_icon_label.setObjectName("searchIcon")
        self._search_icon_label.setFixedSize(20, 20)
        self._search_icon_label.setPixmap(icon_pixmap("search", tc("primary"), 20))
        self._search_icon_label.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
        sb_lay.addWidget(self._search_icon_label)
        self.search = QLineEdit(); self.search.setPlaceholderText("Search profiles…")
        self.search.setTextMargins(0, 0, 0, 0)
        self.search.installEventFilter(self)
        self.search.textChanged.connect(self.refresh_profiles)
        sb_lay.addWidget(self.search, 1)
        top.addWidget(self.search_box, 1)
        top.addStretch()
        # Theme is a button (coloured dots + name), not a dropdown field.
        self.theme_btn = btn("", soft=True, icon="tag")
        self.theme_btn.setMinimumHeight(44); self.theme_btn.setToolTip("Change theme colour")
        self.theme_btn.clicked.connect(self.show_theme_menu)
        top.addWidget(self.theme_btn)
        # Bell = notifications ON/OFF toggle. NoFocus: click par focus wala
        # box nahi banta; ON violet bhara hua, OFF grey kata hua bell.
        self.bell_btn = QPushButton()
        self.bell_btn.setCheckable(True)
        self.bell_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.bell_btn.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.bell_btn.setFixedSize(44, 44)
        self.bell_btn.setChecked(self.notifications_on())
        self.bell_btn.toggled.connect(self.toggle_notifications)
        top.addWidget(self.bell_btn)
        self._refresh_bell()
        help_b = btn("Help", soft=True, icon="help"); help_b.setMinimumHeight(44); help_b.setToolTip("Help")
        self.help_btn = help_b
        help_b.clicked.connect(lambda: orbit_info(self, "Help", "Orbit Browser\n\nCreate profiles, organise them with groups and tags, and manage proxies, extensions and your team."))
        top.addWidget(help_b)
        # Personal account dropdown: avatar + name + chevron.
        # Menu order: Profile Settings, Settings, then Logout at the bottom.
        self.avatar_label = QLabel("D"); self.avatar_label.setObjectName("avatar")
        self.avatar_label.setFixedSize(36,36); self.avatar_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.avatar_label.setScaledContents(True)
        self.top_user = QLabel("Demo User"); self.top_user.setStyleSheet("font-size:13px;font-weight:800;background:transparent;")
        self.top_user_sub = QLabel("Owner · Team Plan"); self.top_user_sub.setStyleSheet("font-size:11px;font-weight:700;background:transparent;")
        self.account_btn = QPushButton()
        self.account_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.account_btn.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.account_btn.setFixedSize(204, 52)
        self.account_btn.setToolTip("Your Orbit Browser account")
        glow = QGraphicsDropShadowEffect(self.account_btn)
        glow.setBlurRadius(18); glow.setOffset(0, 4)
        _gc = QColor(tc("primary")); _gc.setAlpha(70); glow.setColor(_gc)
        self.account_btn.setGraphicsEffect(glow)
        ab = QHBoxLayout(self.account_btn); ab.setContentsMargins(6,4,8,4); ab.setSpacing(10)
        ab.addWidget(self.avatar_label)
        ut = QVBoxLayout(); ut.setSpacing(1)
        ut.addWidget(self.top_user); ut.addWidget(self.top_user_sub); ab.addLayout(ut, 1)
        self.account_chev = QLabel("▾")
        self.account_chev.setFixedSize(24, 24)
        self.account_chev.setAlignment(Qt.AlignmentFlag.AlignCenter)
        ab.addWidget(self.account_chev)
        for wdg in (self.avatar_label, self.top_user, self.top_user_sub, self.account_chev):
            wdg.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
        self._style_account_btn()
        self.account_btn.clicked.connect(self.show_account_menu)
        top.addWidget(self.account_btn)
        rl.addWidget(topbar)

        content = QWidget(); cl = QVBoxLayout(content); cl.setContentsMargins(14,10,14,12); cl.setSpacing(0)
        self.pages = QStackedWidget()
        self.pages.addWidget(self.page_profiles())
        self.pages.addWidget(self.page_groups())
        self.pages.addWidget(self.page_tags())
        self.pages.addWidget(self.page_recycle())
        self.pages.addWidget(self.page_proxies())
        self.pages.addWidget(self.page_extensions())
        self.pages.addWidget(self.page_team())
        self.pages.addWidget(self.page_settings())
        cl.addWidget(self.pages, 1); rl.addWidget(content, 1)
        root.addWidget(right, 1)
        self.show_section(0)
        return page

    def show_how_to_use(self):
        """Tutorial video + help steps, from the How to Use button
        below the sidebar menu."""
        dlg = QDialog(self); dlg.setWindowTitle("How to Use — Orbit Browser")
        dlg.resize(860, 640)
        lay = QVBoxLayout(dlg); lay.setContentsMargins(22, 18, 22, 18); lay.setSpacing(12)
        title = QLabel("How to Use Orbit Browser")
        title.setStyleSheet("font-size:22px;font-weight:800;background:transparent;")
        lay.addWidget(title)
        sub = QLabel("Watch the short tutorial video, then follow the steps below.")
        sub.setObjectName("muted"); sub.setWordWrap(True); lay.addWidget(sub)
        video_path = next((c for c in (BASE / "ad.mp4", BASE / "orbit-ad.mp4",
                                     BASE / "how-to-use.mp4", BASE / "tutorial.mp4",
                                     BASE.parent / "ad.mp4", BASE.parent / "tutorial.mp4")
                           if c.exists()), BASE / "tutorial.mp4")
        self._help_player = None
        if video_path.exists():
            # Lazy player: creating QMediaPlayer / setSource on the UI thread
            # while the dialog opens can hang the app (not responding).
            # The dialog shows first; the player is built only on Play,
            # and playback starts when media is loaded, with error text
            # instead of a frozen window.
            video_holder = QFrame(); video_holder.setMinimumHeight(340)
            video_holder.setStyleSheet("background:#111827;border-radius:16px;")
            vh_lay = QVBoxLayout(video_holder); vh_lay.setContentsMargins(0, 0, 0, 0)
            status = QLabel("Press Play Tutorial to watch the video.")
            status.setAlignment(Qt.AlignmentFlag.AlignCenter)
            status.setStyleSheet("color:#cbd5e1;font-size:14px;font-weight:600;background:transparent;")
            vh_lay.addWidget(status, 1)
            lay.addWidget(video_holder, 1)
            row = QHBoxLayout(); row.setSpacing(10)
            play = btn("Play Tutorial", primary=True, icon="play")
            pause = btn("Pause", icon="pause")
            restart = btn("Restart", icon="refresh")
            row.addWidget(play); row.addWidget(pause); row.addWidget(restart); row.addStretch()
            lay.addLayout(row)
            state = {"player": None, "loading": False}
            def ensure_player():
                if state["player"] is not None:
                    return state["player"]
                from PyQt6.QtMultimedia import QMediaPlayer, QAudioOutput
                from PyQt6.QtMultimediaWidgets import QVideoWidget
                video = QVideoWidget(); video.setMinimumHeight(340)
                vh_lay.replaceWidget(status, video)
                status.hide()
                player = QMediaPlayer(dlg)
                player.setVideoOutput(video)
                player.setAudioOutput(QAudioOutput(dlg))
                def on_status(ms):
                    from PyQt6.QtMultimedia import QMediaPlayer as MP
                    if ms in (MP.MediaStatus.LoadedMedia, MP.MediaStatus.BufferedMedia):
                        state["loading"] = False
                        player.play()
                    elif ms == MP.MediaStatus.InvalidMedia:
                        state["loading"] = False
                        play.setEnabled(True); play.setText("Play Tutorial")
                def on_error(err, msg=""):
                    state["loading"] = False
                    play.setEnabled(True); play.setText("Play Tutorial")
                player.mediaStatusChanged.connect(on_status)
                try:
                    player.errorOccurred.connect(on_error)
                except Exception:
                    pass
                state["player"] = player
                self._help_player = player
                return player
            def start_play(from_start=False):
                if state["loading"]:
                    return
                try:
                    player = ensure_player()
                except Exception:
                    status.setText("Video player could not start on this PC.")
                    status.show()
                    return
                from PyQt6.QtCore import QUrl
                if from_start or not player.source().isValid():
                    state["loading"] = True
                    play.setEnabled(False); play.setText("Loading...")
                    def give_up():
                        if state["loading"]:
                            state["loading"] = False
                            play.setEnabled(True); play.setText("Play Tutorial")
                    QTimer.singleShot(15000, give_up)
                    player.setSource(QUrl.fromLocalFile(str(video_path)))
                    if from_start:
                        player.setPosition(0)
                else:
                    player.play()
            play.clicked.connect(lambda: start_play(False))
            pause.clicked.connect(lambda: state["player"] and state["player"].pause())
            restart.clicked.connect(lambda: start_play(True))
        steps = QLabel(
            "<b>1.</b> Register or sign in with your email.<br>"
            "<b>2.</b> Download the engine from the notification or Settings.<br>"
            "<b>3.</b> Create Profile — platform, proxy, fingerprint, preference.<br>"
            "<b>4.</b> Open a profile; cookies stay saved, cache is deleted on close.<br>"
            "<b>5.</b> Organise with Groups, Tags, Proxy and Extensions.<br>"
            "<b>6.</b> Team: add members, owner can see team profiles.<br>"
            "<b>7.</b> Settings: theme colour, cache, Windows notifications on/off.<br>"
            "<b>8.</b> Free limits: 5 profiles, 5 new/day, 20 openings/day. "
            "When a limit is full, the Upgrade Plan popup appears.")
        steps.setWordWrap(True)
        steps.setStyleSheet("font-size:13px;font-weight:600;background:transparent;")
        steps_card = QFrame(); steps_card.setObjectName("fpCard")
        sc_lay = QVBoxLayout(steps_card)
        sc_lay.setContentsMargins(18, 14, 18, 14); sc_lay.addWidget(steps)
        lay.addWidget(steps_card)
        close = btn("Close", primary=True); close.clicked.connect(dlg.accept)
        lay.addWidget(close)
        dlg.exec()
        if self._help_player is not None:
            self._help_player.stop()

    def _account_picture_path(self):
        pic = (self.data.get("current_user") or {}).get("picture") or ""
        if pic:
            fp = BASE / pic
            if fp.exists():
                return fp
        return None

    def _refresh_account_ui(self):
        cu = self.data.get("current_user") or {}
        name = cu.get("name") or "Demo User"
        email = cu.get("email") or ""
        if hasattr(self, "top_user"):
            self.top_user.setText(name)
        if hasattr(self, "top_user_sub"):
            role = ((self.data.get("server") or {}).get("role") or "owner").title()
            self.top_user_sub.setText(f"{role} · Team Plan")
        if hasattr(self, "avatar_label"):
            fp = self._account_picture_path()
            pix = QPixmap(str(fp)) if fp else QPixmap()
            if not pix.isNull():
                self.avatar_label.setPixmap(rounded_pixmap(pix, 36, 18))
                self.avatar_label.setText("")
            else:
                self.avatar_label.setPixmap(QPixmap())
                self.avatar_label.setText((name[:1] or "U").upper())
        if hasattr(self, "user_label") and email:
            self.user_label.setText(f"{name}\n{email}")

    def show_theme_menu(self):
        menu = QMenu(self)
        current = self.data.get("theme", "Violet Orbit")
        for name, t in THEMES.items():
            act = QAction(("✓  " if name == current else "     ") + name, self)
            act.setIcon(orbit_icon("tag", t["primary"], 18))
            act.triggered.connect(lambda _=False, n=name: self.apply_theme(n))
            menu.addAction(act)
        menu.exec(self.theme_btn.mapToGlobal(self.theme_btn.rect().bottomLeft()))

    def show_account_menu(self):
        cu = self.data.get("current_user") or {}
        t = getattr(self, "theme", None) or _CURRENT_THEME
        primary = t.get("primary") or tc("primary"); primary2 = t.get("primary2") or tc("primary2")
        soft = t.get("soft") or tc("soft"); line = t.get("line") or tc("line")
        muted = t.get("muted") or tc("muted"); text = t.get("text") or tc("text")
        menu = QMenu(self); menu.setMinimumWidth(272)
        # Rounded corners ke bahar kaala box na aaye: translucent background,
        # koi graphics shadow nahi (shadow corners kaale kar deta tha).
        menu.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        menu.setWindowFlags(Qt.WindowType.Popup
                            | Qt.WindowType.FramelessWindowHint
                            | Qt.WindowType.NoDropShadowWindowHint)
        menu.setStyleSheet(
            f"QMenu {{ background: white; border: 1px solid {line};"
            " border-radius: 18px; padding: 5px; }"
            "QMenu::icon { padding-left: 12px; }"
            f"QMenu::item {{ border-radius: 12px; padding: 8px 16px 8px 42px;"
            f" font-weight: 700; font-size: 13px; color: {text}; }}"
            f"QMenu::item:selected {{ background: qlineargradient(x1:0,y1:0,x2:1,y2:0,"
            f" stop:0 {soft}, stop:1 #ffffff); color: {primary}; }}"
            f"QMenu::separator {{ height: 1px; background: {line}; margin: 5px 8px; }}")
        # Premium header: avatar + name + email on a soft gradient card.
        head_w = QWidget()
        head_w.setStyleSheet(
            f"background: qlineargradient(x1:0,y1:0,x2:1,y2:1,"
            f" stop:0 {soft}, stop:1 #ffffff); border-radius: 14px;")
        hl = QHBoxLayout(head_w); hl.setContentsMargins(12, 10, 12, 10); hl.setSpacing(11)
        av = QLabel()
        av.setFixedSize(42, 42); av.setAlignment(Qt.AlignmentFlag.AlignCenter)
        av.setScaledContents(True)
        fp = self._account_picture_path()
        pix = QPixmap(str(fp)) if fp else QPixmap()
        if not pix.isNull():
            av.setPixmap(rounded_pixmap(pix, 42, 21))
        else:
            av.setText(((cu.get("name") or "U")[:1]).upper())
            av.setStyleSheet(
                f"background: qlineargradient(x1:0,y1:0,x2:1,y2:1,"
                f" stop:0 {primary}, stop:1 {primary2}); color: white;"
                " border-radius: 21px; font-size: 17px; font-weight: 800;")
        hl.addWidget(av)
        vt = QVBoxLayout(); vt.setSpacing(1)
        nm = QLabel(cu.get("name") or "Demo User")
        nm.setStyleSheet(f"font-size:14px;font-weight:800;color:{text};background:transparent;")
        vt.addWidget(nm)
        if cu.get("email"):
            em = QLabel(cu["email"])
            em.setStyleSheet(f"font-size:11px;font-weight:600;color:{muted};background:transparent;")
            vt.addWidget(em)
        hl.addLayout(vt, 1)
        head_act = QWidgetAction(menu); head_act.setDefaultWidget(head_w)
        menu.addAction(head_act)
        menu.addSeparator()
        a1 = QAction("Profile Settings", self); a1.setIcon(orbit_icon("profiles", primary, 19))
        a1.triggered.connect(self.show_profile_settings); menu.addAction(a1)
        a2 = QAction("Settings", self); a2.setIcon(orbit_icon("settings", primary, 19))
        a2.triggered.connect(lambda: self.show_section(7)); menu.addAction(a2)
        menu.addSeparator()
        a3 = QAction("Logout", self); a3.setIcon(orbit_icon("logout", "#dc2626", 19))
        a3.triggered.connect(self.do_logout); menu.addAction(a3)
        self._style_account_btn(menu_open=True)
        try:
            br = self.account_btn.mapToGlobal(self.account_btn.rect().bottomRight())
            menu.exec(QPoint(br.x() - menu.sizeHint().width(), br.y() + 6))
        finally:
            self._style_account_btn(menu_open=False)

    def show_profile_settings(self):
        """Personal account: picture, name, password change."""
        cu = dict(self.data.get("current_user") or {})
        email = cu.get("email") or self.data.get("user") or ""
        dlg, body, foot = styled_dialog(self, "Profile Settings",
                                        "Your Orbit Browser account", width=520)
        pic_row = QHBoxLayout(); pic_row.setSpacing(14)
        preview = QLabel((cu.get("name") or "U")[:1].upper())
        preview.setObjectName("avatar"); preview.setFixedSize(76, 76)
        preview.setAlignment(Qt.AlignmentFlag.AlignCenter); preview.setScaledContents(True)
        preview.setStyleSheet("font-size:30px;font-weight:800;color:white;border-radius:38px;"
                              f"background: qlineargradient(x1:0,y1:0,x2:1,y2:1, stop:0 {tc('primary')}, stop:1 {tc('primary2')});")
        def show_preview():
            fp = self._account_picture_path()
            pix = QPixmap(str(fp)) if fp else QPixmap()
            if not pix.isNull():
                preview.setPixmap(rounded_pixmap(pix, 76, 38))
                preview.setText("")
            else:
                preview.setPixmap(QPixmap())
                preview.setText(((name_edit.text().strip() or "U")[:1]).upper())
        pic_btns = QVBoxLayout(); pic_btns.setSpacing(8)
        change_pic = btn("Change Picture", soft=True, icon="profile")
        remove_pic = btn("Remove Picture", danger=True, icon="trash")
        def pick_picture():
            path, _ = QFileDialog.getOpenFileName(
                dlg, "Choose profile picture", "",
                "Images (*.png *.jpg *.jpeg *.webp *.bmp)")
            if not path:
                return
            src = Path(path)
            if QPixmap(str(src)).isNull():
                orbit_warning(dlg, "Profile Picture", "That file is not a valid image."); return
            dest_dir = USER_DIR / "account"; dest_dir.mkdir(parents=True, exist_ok=True)
            dest = dest_dir / f"profile-picture{src.suffix.lower()}"
            for old in dest_dir.glob("profile-picture.*"):
                if old != dest:
                    old.unlink(missing_ok=True)
            shutil.copyfile(src, dest)
            self.data.setdefault("current_user", {})["picture"] = f"account/{dest.name}"
            for a in self.data.get("accounts", []):
                if a.get("email", "").lower() == email.lower():
                    a["picture"] = f"account/{dest.name}"
            save_data(self.data); show_preview(); self._refresh_account_ui()
        def clear_picture():
            fp = self._account_picture_path()
            if fp:
                fp.unlink(missing_ok=True)
            self.data.setdefault("current_user", {})["picture"] = ""
            for a in self.data.get("accounts", []):
                if a.get("email", "").lower() == email.lower():
                    a["picture"] = ""
            save_data(self.data); show_preview(); self._refresh_account_ui()
        change_pic.clicked.connect(pick_picture); remove_pic.clicked.connect(clear_picture)
        pic_btns.addWidget(change_pic); pic_btns.addWidget(remove_pic); pic_btns.addStretch()
        pic_row.addWidget(preview); pic_row.addLayout(pic_btns); pic_row.addStretch()
        body.addLayout(pic_row)
        body.addWidget(QLabel("<b>Name</b>"))
        name_edit = QLineEdit(cu.get("name") or ""); name_edit.setPlaceholderText("Your name")
        body.addWidget(name_edit)
        body.addWidget(QLabel("<b>Email</b>"))
        email_edit = QLineEdit(email); email_edit.setReadOnly(True); body.addWidget(email_edit)
        body.addWidget(QLabel("<b>Change Password</b>"))
        cur_edit = QLineEdit(); cur_edit.setEchoMode(QLineEdit.EchoMode.Password)
        cur_edit.setPlaceholderText("Current password"); body.addWidget(cur_edit)
        new_edit = QLineEdit(); new_edit.setEchoMode(QLineEdit.EchoMode.Password)
        new_edit.setPlaceholderText("New password (at least 6 characters)"); body.addWidget(new_edit)
        conf_edit = QLineEdit(); conf_edit.setEchoMode(QLineEdit.EchoMode.Password)
        conf_edit.setPlaceholderText("Confirm new password"); body.addWidget(conf_edit)
        note = QLabel("Leave the password fields empty to keep your current password. "
                      "Saved profile sessions are re-encrypted automatically when the password changes.")
        note.setWordWrap(True); note.setObjectName("muted"); body.addWidget(note)
        show_preview()
        cancel = btn("Cancel"); cancel.clicked.connect(dlg.reject); foot.addWidget(cancel)
        save = btn("Save Profile Settings", primary=True, icon="check"); foot.addWidget(save)
        def do_save():
            name = name_edit.text().strip()
            if not name:
                orbit_warning(dlg, "Profile Settings", "Please enter your name."); return
            cur, new, conf = cur_edit.text(), new_edit.text(), conf_edit.text()
            if new or conf or cur:
                if len(new) < 6:
                    orbit_warning(dlg, "Change Password", "New password must be at least 6 characters."); return
                if new != conf:
                    orbit_warning(dlg, "Change Password", "New password and confirm password do not match."); return
                if not cur:
                    orbit_warning(dlg, "Change Password", "Please enter your current password."); return
                ok, err = self._change_account_password(email, cur, new)
                if not ok:
                    orbit_warning(dlg, "Change Password", err); return
            self.data.setdefault("current_user", {}).update({"name": name, "email": email})
            for a in self.data.get("accounts", []):
                if a.get("email", "").lower() == email.lower():
                    a["name"] = name
            save_data(self.data)
            if self.is_server_user():
                self._sync_async(lambda: server_request(
                    "PUT", "/api/me", {"name": name}, token=self.server_token()))
            self._refresh_account_ui(); dlg.accept()
            self.notify("Profile Settings saved", "Your account profile has been updated.", icon="check")
        save.clicked.connect(do_save)
        dlg.exec()

    def _change_account_password(self, email, current, new):
        """Server account: change on server + re-encrypt saved sessions with the
        new password key. Local/demo account: update the local hash."""
        if self.is_server_user():
            old_key = getattr(self, "_sync_key", None)
            status, resp = server_request(
                "POST", "/api/change-password",
                {"current_password": current, "new_password": new},
                token=self.server_token())
            if not resp.get("ok"):
                return False, resp.get("error") or f"Password could not be changed ({status})."
            new_key = derive_sync_key(email, new)
            # Re-encrypt every saved session blob old-key -> new-key, then push.
            for p in self.data.get("profiles", []):
                if not self._own_profile(p):
                    continue
                blob = read_session_enc(p["id"])
                if blob and blob.get("enc") and old_key:
                    try:
                        payload = decrypt_session(old_key, p["id"], blob["enc"])
                        blob["enc"] = encrypt_session(new_key, p["id"], payload)
                        session_enc_path(p["id"]).write_text(json.dumps(blob), encoding="utf-8")
                    except Exception:
                        pass
            self._sync_key = new_key
            if (self.data.get("session") or {}).get("signed_in"):
                self._save_session(email, (self.data.get("current_user") or {}).get("name") or "")
            for a in self.data.get("accounts", []):
                if a.get("email", "").lower() == email.lower():
                    a["password_hash"] = self._hash(new)
            save_data(self.data)
            self._sync_async(lambda: self.sync_up())
            return True, ""
        account = next((a for a in self.data.get("accounts", [])
                        if a.get("email", "").lower() == email.lower()), None)
        if not account or account.get("password_hash") != self._hash(current):
            return False, "Current password is incorrect."
        account["password_hash"] = self._hash(new)
        save_data(self.data)
        return True, ""

    def do_logout(self):
        # Sirf khud Logout karne par hi logout hota hai: saved session,
        # server token aur sync key sab clear, reopen par login window.
        self.logged_in = False
        self._sync_key = None
        self._clear_session()
        if isinstance(self.data.get("server"), dict):
            self.data["server"]["token"] = ""
        save_data(self.data)
        if self.data.get("settings", {}).get("auto_clear_cache", True):
            clear_cache()
        self.stack.setCurrentWidget(self.login_page)
        self._fit_login_window()
        QTimer.singleShot(0, self._fit_login_window)

    def _refresh_nav_icons(self):
        light = self.data.get("theme") == "Light Clean"
        for idx, b in getattr(self, "nav_buttons", []):
            active = b.property("active")
            color = "#ffffff" if active else tc("side_muted")
            b.setIcon(orbit_icon(self.nav_icons[idx], color, 20))
            b.setIconSize(QSize(20, 20))

    def show_section(self, i):
        self.pages.setCurrentIndex(i)
        self.top_title.setText(self.sections[i]); self.top_sub.setText(self.section_subs[i])
        for idx, b in self.nav_buttons:
            b.setProperty("active", idx == i); b.style().unpolish(b); b.style().polish(b)
        self._refresh_nav_icons()
        if i == 7:
            for cb, key, default in ((getattr(self, "windows_notify_cb", None), "windows_notifications", True),
                                     (getattr(self, "auto_clear_cb", None), "auto_clear_cache", True)):
                if cb is not None:
                    cb.blockSignals(True)
                    cb.setChecked(bool(self.data.get("settings", {}).get(key, default)))
                    cb.blockSignals(False); cb.update()
            self.refresh_storage(); self.refresh_engine_ui()

    def stat_cards(self, items):
        row = QHBoxLayout(); row.setSpacing(14); self.stat_labels = {}
        icons = {"profiles": "profiles", "running": "play", "team": "team", "proxies": "proxy", "groups": "group", "recycle": "recycle"}
        for key, label in items:
            card = QFrame(); card.setObjectName("statCard")
            lay = QHBoxLayout(card); lay.setContentsMargins(17, 15, 17, 15); lay.setSpacing(13)
            icon = QLabel(); icon.setFixedSize(44,44); icon.setAlignment(Qt.AlignmentFlag.AlignCenter)
            icon.setPixmap(icon_pixmap(icons.get(key, "profiles"), "#ffffff", 24))
            icon.setStyleSheet("border-radius:13px;")
            if not hasattr(self, "stat_icons"): self.stat_icons = []
            self.stat_icons.append(icon)
            lay.addWidget(icon)
            vt = QVBoxLayout(); vt.setSpacing(1)
            num = QLabel("0"); num.setObjectName("statNum")
            cap = QLabel(label); cap.setObjectName("muted"); cap.setStyleSheet("font-size:12px;font-weight:700;background:transparent;")
            vt.addWidget(num); vt.addWidget(cap); lay.addLayout(vt); lay.addStretch(); row.addWidget(card)
            self.stat_labels[key] = num
        return row

    # ---------- pages ----------
    def page_profiles(self):
        w = QWidget(); lay = QVBoxLayout(w); lay.setSpacing(10)
        lay.addLayout(self.stat_cards([("profiles", "Total profiles"), ("running", "Running now"), ("team", "Team members"), ("proxies", "Proxies available")]))
        bar = QHBoxLayout(); bar.setSpacing(10)
        create = btn("Create Profile", hero=True, icon="plus"); create.setMinimumWidth(200); create.clicked.connect(lambda: self.create_profile())
        quick_create = btn("Quick Create", soft=True, icon="bolt"); quick_create.setMinimumHeight(44)
        quick_create.setMinimumWidth(148); quick_create.clicked.connect(self.quick_create_profiles)
        imp = btn("Import", soft=True, icon="import"); imp.setMinimumHeight(44); imp.clicked.connect(lambda: orbit_info(self, "Import Profiles", "Bulk profile import will be available in a later step."))
        self.group_filter = OrbitComboBox(); self.group_filter.addItem("All Groups"); self.group_filter.addItems(self.data["groups"])
        self.group_filter.currentTextChanged.connect(self.refresh_profiles)
        self.status_filter = OrbitComboBox(); self.status_filter.addItems(["All Status", "Ready", "Recycle Bin"])
        select_all = btn("Select All", soft=True, icon="check"); select_all.setMinimumHeight(44)
        select_all.clicked.connect(self.toggle_select_all)
        self.bulk_open_btn = btn("Open Selected", primary=True, icon="play")
        self.bulk_open_btn.setMinimumHeight(44)
        self.bulk_open_btn.setToolTip("Open selected profiles one by one, 10 seconds apart. No bulk limit.")
        self.bulk_open_btn.clicked.connect(self.bulk_open_selected)
        self.bulk_cancel_btn = btn("Cancel Queue", danger=True, icon="close")
        self.bulk_cancel_btn.setMinimumHeight(44); self.bulk_cancel_btn.hide()
        self.bulk_cancel_btn.clicked.connect(self.cancel_bulk_queue)
        bar.addWidget(create); bar.addWidget(quick_create); bar.addWidget(imp)
        bar.addWidget(select_all); bar.addWidget(self.bulk_open_btn); bar.addWidget(self.bulk_cancel_btn)
        bar.addStretch()
        lay.addLayout(bar)
        bar2 = QHBoxLayout(); bar2.setSpacing(10)
        self.group_filter.setMinimumWidth(178); self.status_filter.setMinimumWidth(168)
        self.group_filter.setMinimumHeight(46); self.status_filter.setMinimumHeight(46)
        bar2.addWidget(self.group_filter); bar2.addWidget(self.status_filter); bar2.addStretch()
        self.profile_count = QLabel(""); self.profile_count.setObjectName("muted"); bar2.addWidget(self.profile_count)
        lay.addLayout(bar2)
        self.profile_table = make_table(["✓", "NO.", "GROUP", "TAG", "PROFILE NAME", "PROXY", "LAST OPENED", "OPERATION"])
        hdr = self.profile_table.horizontalHeader()
        hdr.setStretchLastSection(False); hdr.setMinimumSectionSize(36)
        for col, width in [(0,56),(1,48),(2,128),(3,92),(4,300),(5,150),(6,148),(7,292)]:
            hdr.setSectionResizeMode(col, QHeaderView.ResizeMode.Fixed); self.profile_table.setColumnWidth(col, width)
        hdr_item = self.profile_table.horizontalHeaderItem(0)
        if hdr_item is not None:
            hdr_item.setTextAlignment(Qt.AlignmentFlag.AlignCenter)
        QTimer.singleShot(0, self._fit_profile_columns)
        self.profile_table.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAsNeeded)
        self.profile_table.setSelectionMode(QTableWidget.SelectionMode.NoSelection)  # tick selection only, no grey preview
        # Clicking anywhere on a profile row (empty space too) toggles its tick.
        self.profile_table.cellClicked.connect(self._profile_row_clicked)
        lay.addWidget(self.profile_table, 1)
        pager = QHBoxLayout()
        self.pager_label = QLabel(""); self.pager_label.setObjectName("muted"); pager.addWidget(self.pager_label)
        self.bulk_status = QLabel(""); self.bulk_status.setObjectName("muted")
        self.bulk_status.setStyleSheet("font-weight:800;background:transparent;")
        pager.addWidget(self.bulk_status); pager.addStretch()
        page1 = btn("1", primary=True); page1.setFixedSize(36,36); pager.addWidget(page1)
        lay.addLayout(pager)
        return w

    def simple_page(self, title, sub, add_label, headers):
        w = QWidget(); lay = QVBoxLayout(w); lay.setSpacing(14)
        lay.addWidget(card_title(title, sub))
        bar = QHBoxLayout(); add = btn(add_label.replace("+  ", ""), primary=True, icon="plus"); bar.addWidget(add); bar.addStretch(); lay.addLayout(bar)
        table = make_table(headers); lay.addWidget(table, 1)
        return w, add, table

    def page_groups(self):
        w, add, self.group_table = self.simple_page("Profile Group", "Organise profiles into groups.", "+  Add Group", ["Group Name", "Profiles", "Operation"])
        add.clicked.connect(lambda: self.add_named("groups", "Add Group", "Group name"))
        return w

    def page_tags(self):
        w, add, self.tag_table = self.simple_page("Tag Management", "Label profiles with tags.", "+  Add Tag", ["Tag Name", "Profiles", "Operation"])
        add.clicked.connect(lambda: self.add_named("tags", "Add Tag", "Tag name"))
        return w

    def page_recycle(self):
        w = QWidget(); lay = QVBoxLayout(w); lay.setSpacing(14)
        lay.addWidget(QLabel("Deleted profiles can be restored or permanently deleted. Cache is deleted when a profile is deleted, so the Recycle Bin takes minimal space."))
        bar = QHBoxLayout()
        self.recycle_count = QLabel(""); self.recycle_count.setObjectName("muted"); bar.addWidget(self.recycle_count); bar.addStretch()
        empty = btn("Empty Recycle Bin", danger=True, icon="trash"); empty.clicked.connect(self.empty_recycle); bar.addWidget(empty)
        lay.addLayout(bar)
        self.recycle_table = make_table(["Profile Name", "Group", "Deleted", "Operation"])
        lay.addWidget(self.recycle_table, 1); return w

    def empty_recycle(self):
        n = len(self.data["recycle"])
        if not n:
            orbit_info(self, "Recycle Bin", "The Recycle Bin is already empty."); return
        if not orbit_question(self, "Empty Recycle Bin", f"Permanently delete all {n} profile(s) in the Recycle Bin?"):
            return
        for p in self.data["recycle"]:
            if self.is_server_user():
                self._sync_async(lambda p=dict(p): self.sync_delete(p))
            shutil.rmtree(PROFILES_DIR / str(p["id"]), ignore_errors=True)
        self.data["recycle"] = []; save_data(self.data); self.refresh_all()
        self.notify("Recycle Bin emptied", f"{n} deleted profile(s) permanently removed.", icon="deleted")

    def page_proxies(self):
        w, add, self.proxy_table = self.simple_page("Proxy Resources", "Save proxies and assign them to profiles.", "+  Add Proxy", ["Name", "Type", "Host", "Port", "Operation"])
        add.clicked.connect(self.add_proxy); return w

    def page_extensions(self):
        w = QWidget(); lay = QVBoxLayout(w); lay.setSpacing(14)
        lay.addWidget(QLabel("Add extensions, enable or disable them, and assign them to profiles. Assigned extensions load when the profile opens."))
        bar = QHBoxLayout(); add = btn("Add Extension", primary=True, icon="plus"); add.clicked.connect(self.add_extension)
        bar.addWidget(add); bar.addStretch()
        self.ext_count = QLabel(""); self.ext_count.setObjectName("muted"); bar.addWidget(self.ext_count); lay.addLayout(bar)
        self.ext_table = make_table(["Extension", "Version", "Status", "Applied To", "Operation"])
        hdr = self.ext_table.horizontalHeader()
        hdr.setSectionResizeMode(4, QHeaderView.ResizeMode.Fixed); self.ext_table.setColumnWidth(4, 330)
        lay.addWidget(self.ext_table, 1); return w

    def page_team(self):
        w, add, self.team_table = self.simple_page("Team Management", "Team members and roles. Members sign in with their own email and password; the owner can see team profiles.", "+  Add Member", ["Name", "Email", "Role", "Operation"])
        add.clicked.connect(self.add_member); return w

    def page_settings(self):
        # Scrollable: at 768px height the theme buttons used to overlap the
        # Browser Engine heading because the page could not scroll.
        outer = QWidget(); ol = QVBoxLayout(outer); ol.setContentsMargins(0, 0, 0, 0)
        scroll = QScrollArea(); scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.Shape.NoFrame)
        w = QWidget(); lay = QVBoxLayout(w); lay.setSpacing(16)
        lay.setContentsMargins(2, 2, 14, 10)
        
        lay.addWidget(QLabel("<b>Appearance — Theme Colour</b>"))
        theme_note = QLabel("Pick a theme colour below — the whole app recolours instantly.")
        theme_note.setObjectName("muted"); lay.addWidget(theme_note)
        grid = QGridLayout(); grid.setSpacing(12)
        for i, (name, t) in enumerate(THEMES.items()):
            b = btn(name); b.setMinimumHeight(44)
            b.setStyleSheet(
                f"QPushButton {{ background:{t['primary']}; color:white; border:2px solid {t['primary']};"
                " border-radius:10px; font-weight:800; padding:8px 14px; }"
                f"QPushButton:hover {{ background:{t['primary']}; color:white;"
                f" border:2px solid {t['primary2']}; }}"
                f"QPushButton:pressed {{ background:{t['primary']}; color:white; }}")
            b.clicked.connect(lambda _=False, n=name: self.apply_theme(n))
            grid.addWidget(b, i // 3, i % 3)
        lay.addLayout(grid)
        lay.addWidget(QLabel("<b>Browser Engine</b>"))
        self.engine_status_label = QLabel("Browser engine is not downloaded yet.")
        self.engine_status_label.setStyleSheet("font-size:16px;font-weight:700;"); lay.addWidget(self.engine_status_label)
        self.engine_progress = QProgressBar(); self.engine_progress.setRange(0, 100); self.engine_progress.setValue(0)
        self.engine_progress.setFormat("0%"); lay.addWidget(self.engine_progress)
        self.engine_download_btn = btn("Download Engine", primary=True, icon="download")
        self.engine_download_btn.clicked.connect(self.start_engine_download); lay.addWidget(self.engine_download_btn)
        self.engine_note_label = QLabel("Download the engine to start. After the download, new profiles will be created and opened on this engine.")
        self.engine_note_label.setWordWrap(True); self.engine_note_label.setObjectName("muted"); lay.addWidget(self.engine_note_label)
        lay.addWidget(QLabel("<b>App Updates</b>"))
        self.app_version_label = QLabel(f"Version {APP_VERSION} — Orbit Browser is up to date. Updates are checked automatically when the app opens.")
        self.app_version_label.setWordWrap(True); self.app_version_label.setObjectName("muted")
        lay.addWidget(self.app_version_label)
        self.update_btn = btn("Check for Updates", icon="download")
        self.update_btn.clicked.connect(lambda: self.check_for_updates(manual=True))
        lay.addWidget(self.update_btn)
        lay.addWidget(QLabel("<b>Storage — Minimal Space</b>"))
        self.cache_label = QLabel("Cache: 0 B"); lay.addWidget(self.cache_label)
        self.storage_note = QLabel("Only profile settings and cookies are kept. Browser cache is deleted automatically, so Orbit Browser takes minimal space on this PC.")
        self.storage_note.setWordWrap(True); self.storage_note.setObjectName("muted"); lay.addWidget(self.storage_note)
        srow = QHBoxLayout()
        clear_btn = btn("Clear Cache Now", primary=True, icon="cache"); clear_btn.clicked.connect(self.clear_cache_now); srow.addWidget(clear_btn)
        refresh_btn = btn("Refresh Storage", icon="refresh"); refresh_btn.clicked.connect(self.refresh_storage); srow.addWidget(refresh_btn); srow.addStretch()
        lay.addLayout(srow)
        self.auto_clear_cb = OrbitToggle("Automatically delete cache when a profile closes and when the app closes")
        self.auto_clear_cb.setChecked(bool(self.data.get("settings", {}).get("auto_clear_cache", True)))
        self.auto_clear_cb.toggled.connect(self.toggle_auto_clear); lay.addWidget(self.auto_clear_cb)
        lay.addWidget(QLabel("<b>Notifications</b>"))
        self.notify_cb = OrbitToggle("Notifications (top bar bell)")
        self.notify_cb.setChecked(self.notifications_on())
        self.notify_cb.toggled.connect(self.toggle_notifications)
        lay.addWidget(self.notify_cb)
        self.windows_notify_cb = OrbitToggle("Show notifications in Windows as well")
        self.windows_notify_cb.setChecked(bool(self.data.get("settings", {}).get("windows_notifications", True)))
        self.windows_notify_cb.toggled.connect(self.toggle_windows_notifications)
        lay.addWidget(self.windows_notify_cb)
        win_note = QLabel("Orbit Browser notifications appear inside the app at the top right, and also in Windows. Turn this off to keep them inside the app only.")
        win_note.setWordWrap(True); win_note.setObjectName("muted"); lay.addWidget(win_note)
        test_btn = btn("Send Test Notification", icon="bell")
        test_btn.clicked.connect(lambda: self.notify(
            "Test notification",
            "Orbit Browser notifications are working in Windows and inside the app.",
            icon="check", timeout=8000, force=True))
        lay.addWidget(test_btn)
        lay.addWidget(QLabel("<b>Server Sync</b>"))
        self.sync_status_label = QLabel("")
        self.sync_status_label.setWordWrap(True); self.sync_status_label.setObjectName("muted")
        lay.addWidget(self.sync_status_label)
        # No Sync button: sync is automatic in the background on
        # sign-in, create, edit, close, restore and delete.
        lay.addWidget(QLabel("<b>Account</b>"))
        self.account_label = QLabel("Server account: sign in with your registered email. Profiles and cookies stay inside your account.")
        self.account_label.setWordWrap(True); lay.addWidget(self.account_label)
        lay.addStretch()
        scroll.setWidget(w); ol.addWidget(scroll)
        self.settings_scroll = scroll
        return outer

    def refresh_storage(self):
        if not hasattr(self, "cache_label"): return
        data_size = DATA_FILE.stat().st_size if DATA_FILE.exists() else 0
        self.cache_label.setText(f"Cache: {fmt_bytes(cache_size())}    •    Profiles & settings data: {fmt_bytes(data_size)}    •    Profiles: {len(self.data['profiles'])}    •    Recycle Bin: {len(self.data['recycle'])}")

    def clear_cache_now(self):
        before = cache_size(); freed = clear_cache(); after = cache_size()
        self.refresh_storage()
        self.notify("Cache cleared",
                    f"Space freed: {fmt_bytes(freed)} (before {fmt_bytes(before)}, now {fmt_bytes(after)}). "
                    "Profiles, cookies and settings were kept.",
                    icon="cache", timeout=6500)

    def toggle_auto_clear(self, checked):
        self.data.setdefault("settings", {})["auto_clear_cache"] = bool(checked)
        save_data(self.data)

    def toggle_windows_notifications(self, checked):
        self.data.setdefault("settings", {})["windows_notifications"] = bool(checked)
        save_data(self.data)
        if checked:
            self.windows_notify("Windows notifications on",
                                "Orbit Browser notifications will now also appear in Windows.",
                                icon="check")

    # ---------- actions ----------
    def create_profile(self, quick=False, existing=None):
        limits = self.plan_limits()
        if not existing and limits["profiles"] >= 0 and len(self.data["profiles"]) >= limits["profiles"]:
            self.show_upgrade_popup("profiles", len(self.data["profiles"]), limits["profiles"]); return
        if not existing and limits["new"] >= 0 and int(self.today_usage().get("new", 0)) >= limits["new"]:
            self.show_upgrade_popup("new", int(self.today_usage().get("new", 0)), limits["new"])
            return
        if not existing and not self.require_engine("create"):
            return
        dlg = CreateProfileDialog(self, self.data, existing)
        if quick and not existing:
            dlg.random_name()
        if dlg.exec() == QDialog.DialogCode.Accepted:
            p = dlg.result_profile()
            if existing:
                idx = next(i for i, x in enumerate(self.data["profiles"]) if x["id"] == existing["id"])
                self.data["profiles"][idx] = p
            else:
                self.data["profiles"].insert(0, p)
            if not existing:
                p["engine"] = "Orbit Browser Engine"
            # A proxy entered in Create Profile is automatically saved
            # in Proxy Resources (no duplicate for same type/host/port).
            pd = p.get("proxy_detail") or {}
            proxy_saved = False
            if pd.get("type") and pd["type"] != "No proxy" and str(pd.get("host", "")).strip():
                if not any(str(x.get("type")) == str(pd["type"]) and
                           str(x.get("host")) == str(pd["host"]) and
                           str(x.get("port")) == str(pd.get("port", ""))
                           for x in self.data["proxies"]):
                    self.data["proxies"].append({
                        "name": f'{p["name"]} proxy', "type": pd["type"],
                        "host": pd["host"], "port": pd.get("port", "")})
                    proxy_saved = True
            save_data(self.data); self.refresh_all()
            if self.is_server_user():
                self._sync_async(lambda p=p: self.sync_up([p]))
            if existing:
                self.notify("Profile updated", f'"{p["name"]}" has been updated.', icon="check")
            else:
                self.bump_usage("new")
                if proxy_saved:
                    self.notify("Proxy saved", "Proxy added to Proxy Resources automatically.", icon="proxy")
                self.notify("Profile created",
                            f'"{p["name"]}" is ready on the Orbit Browser engine.', icon="profile")
                self.check_profile_limit()

    def quick_create_profiles(self):
        if not self.require_engine("create"):
            return
        dlg = QuickCreateDialog(self, self.data)
        if dlg.exec() != QDialog.DialogCode.Accepted:
            return
        count = dlg.count.value(); group = dlg.group.currentText()
        device = getattr(dlg, "device", "PC")
        if group == QuickCreateDialog.NEW_GROUP:
            group = "Default Group"
        limits = self.plan_limits()
        if limits["profiles"] >= 0 and len(self.data["profiles"]) + count > limits["profiles"]:
            self.show_upgrade_popup("profiles", len(self.data["profiles"]), limits["profiles"]); return
        if limits["new"] >= 0 and int(self.today_usage().get("new", 0)) + count > limits["new"]:
            self.show_upgrade_popup("new", int(self.today_usage().get("new", 0)), limits["new"]); return
        made = []
        for _ in range(count):
            name = "Profile " + "".join(random.choices(string.digits, k=6))
            made.append({
                "id": uuid.uuid4().hex[:8], "name": name, "platform": "Blank Page",
                "group": group, "tag": "", "username": "", "password": "",
                "twofa": "", "cookie": "", "notes": "",
                "proxy_detail": {"type": "No proxy", "host": "", "port": "",
                                 "username": "", "password": ""},
                "proxy": "No proxy", "startup": "about:blank", "created": now(),
                "engine": "Orbit Browser Engine", "create_mode": "quick-batch",
                "fingerprint": (auto_fingerprint(device) if dlg.with_fingerprint
                                else {"mode": "none", "device": device}),
                "proxy_enabled": True,
                "extensions": [e["id"] for e in self.data.get("extensions", [])
                               if e.get("enabled") and e.get("profiles") == "all"],
            })
        self.data["profiles"] = made + self.data["profiles"]
        if hasattr(self, "group_filter"):
            cur = self.group_filter.currentText()
            self.group_filter.blockSignals(True)
            self.group_filter.clear()
            self.group_filter.addItem("All Groups")
            self.group_filter.addItems(self.data["groups"])
            self.group_filter.setCurrentText(cur if cur in self.data["groups"] else "All Groups")
            self.group_filter.blockSignals(False)
        usage = self.today_usage(); usage["new"] = int(usage.get("new", 0)) + count
        save_data(self.data); self.refresh_all()
        if self.is_server_user():
            self._sync_async(lambda made=list(made): self.sync_up(made))
        self.notify("Profiles created",
                    f"{count} {device} profiles created in {group}"
                    + (" with auto fingerprint." if dlg.with_fingerprint else " without fingerprint."),
                    icon="profile")
        self.check_profile_limit()

    def is_owner_account(self):
        srv = self.data.get("server") or {}
        return (srv.get("role") == "owner" or srv.get("plan") == "enterprise"
                or self.plan_limits()["opens"] < 0)

    def open_profile(self, p, bypass_open_limit=False):
        limits = self.plan_limits()
        if (not bypass_open_limit and limits["opens"] >= 0
                and int(self.today_usage().get("opens", 0)) >= limits["opens"]):
            self.show_upgrade_popup("opens", int(self.today_usage().get("opens", 0)), limits["opens"])
            return False
        if not self.require_engine("open"):
            return False
        opens = self.bump_usage("opens")
        if limits["opens"] > 0 and opens == int(limits["opens"] * 0.9):
            self.notify("Openings almost full",
                        f"{opens} of {limits['opens']} free openings used today. "
                        f"Only {limits['opens'] - opens} openings left today.",
                        icon="warning", timeout=7000)
        if not hasattr(self, "_running"): self._running = {}
        if p["id"] in self._running and self._running[p["id"]].poll() is None:
            self.notify("Profile already open", f'"{p["name"]}" is already running.', icon="profile")
            return True
        if self.is_server_user():
            allowed, resp = self.server_open_count(p)
            if not allowed and not bypass_open_limit:
                lim = (resp.get("limits") or {}).get("opens_per_day", limits["opens"])
                used = (resp.get("usage") or {}).get("opens_today", lim)
                self.show_upgrade_popup("opens", int(used), int(lim))
                return False
        # Server se aayi hui encrypted session wapas profile mein rakho.
        if session_needs_restore(p):
            restore_profile_session(p, getattr(self, "_sync_key", None))
        seed = profile_seed(p); p["seed"] = seed
        fp = p.get("fingerprint") or {}
        sw, sh = alias_resolution(seed)
        is_mobile = str(fp.get("device") or "").lower() == "mobile"
        if is_mobile and "x" in str(fp.get("resolution") or ""):
            try:
                sw, sh = (int(v) for v in str(fp["resolution"]).lower().split("x")[:2])
            except Exception:
                pass
        if fp.get("mode") == "custom":
            try:
                res = str(fp.get("resolution") or "")
                if "x" in res:
                    sw, sh = (int(v) for v in res.lower().split("x")[:2])
            except Exception:
                pass
        cores = alias_cores(fp.get("cpu") or fp.get("cores") or 8, seed)
        anchor = alias_anchor(str(fp.get("gpu") or fp.get("gpu_vendor") or ""), seed)
        profile_dir = PROFILES_DIR / str(p["id"]); profile_dir.mkdir(parents=True, exist_ok=True)
        # Meta Orbit order: sticky proxy + clean-IP retry + real exit geo
        # first, then timezone/locale from that exit IP.
        proxy = p.get("proxy_detail") or {}
        proxy_used = (isinstance(proxy, dict) and proxy.get("host")
                      and str(proxy.get("type") or "") not in ("", "No proxy", "SSH")
                      and bool(p.get("proxy_enabled", True)))
        proxy_geo = None
        if proxy_used:
            proxy, proxy_geo = prepare_proxy_geo(proxy, p["id"])
        geo_tz, geo_loc = resolve_geo(fp, proxy if proxy_used else {})
        if proxy_geo:
            if str(fp.get("timezone") or "") in ("", "Based on IP") and proxy_geo.get("timezone"):
                geo_tz = proxy_geo["timezone"]
            code = str(proxy_geo.get("country_code") or "").lower()
            if str(fp.get("language") or "") in ("", "Based on IP") and code in _COUNTRY_GEO:
                geo_loc = _COUNTRY_GEO[code][1]
        apply_profile_prefs(profile_dir, proxy_used, geo_loc)
        flags = [f"--user-data-dir={profile_dir}", "--profile-directory=Default",
                 "--no-first-run", "--no-default-browser-check", "--disable-infobars",
                 "--disable-session-crashed-bubble", "--hide-crash-restore-bubble",
                 "--window-position=0,0",
                 (f"--window-size=540,960" if is_mobile else
                  f"--window-size={min(sw, 1920)},{min(max(sh - 40, 400), 1040)}"),
                 "--force-device-scale-factor=1",
                 f"--fingerprint={seed}", "--fingerprint-platform=windows",
                 "--fingerprint-timezone=" + geo_tz,
                 "--fingerprint-locale=" + geo_loc,
                 f"--fingerprint-screen-width={sw}", f"--fingerprint-screen-height={sh}",
                 f"--fingerprint-hardware-concurrency={cores}",
                 "--fingerprint-noise", f"--fingerprint-anchor={anchor}"]
        # Remaining engine fingerprint qualities, tested on PixelScan
        # 2026-12-23 (each alone + all three together: Consistent, no
        # proxy, no masking, no automated) with CORRECT values:
        # - device-memory capped at 8 (Chrome's own maximum; 16/32 in
        #   the form still report 8, like a real Chrome)
        # - geolocation = real exit IP lat/lon (proxy exit, or direct
        #   public IP when no proxy), accuracy 100
        # - webrtc-ip = real exit IP, so WebRTC matches the visible IP
        try:
            mem = int(fp.get("memory") or 8)
        except Exception:
            mem = 8
        device_memory = 8 if mem >= 8 else (4 if mem >= 4 else 2)
        flags.append(f"--fingerprint-device-memory={device_memory}")
        exit_geo = proxy_geo if proxy_used else direct_geo()
        if exit_geo and exit_geo.get("lat") is not None and exit_geo.get("lon") is not None:
            flags.append(f"--fingerprint-geolocation={exit_geo['lat']},{exit_geo['lon']},100")
        if exit_geo and exit_geo.get("ip"):
            flags.append(f"--fingerprint-webrtc-ip={exit_geo['ip']}")
        # Proxy detail is stored in proxy_detail; p["proxy"] is only the
        # display text shown in the list (e.g. "HTTP host:823").
        # `proxy` here already carries the sticky session (see above).
        auth_ext_dir = None
        if proxy_used:
            # Meta Orbit route: direct --proxy-server=scheme://host:port
            # plus the proxy-auth extension for the login challenge.
            # (The old local 127.0.0.1 forwarder stays only for SOCKS5,
            # whose login Chrome cannot answer via extension.)
            scheme = str(proxy.get("type") or "HTTP").lower()
            if True:  # forwarder route (auth-ext route not answering yet)
                try:
                    forwarder = LocalProxyForwarder(proxy)
                except Exception as e:
                    self.notify("Proxy could not start", str(e),
                                icon="warning", timeout=12000)
                    return False
                if not hasattr(self, "_proxy_forwarders"):
                    self._proxy_forwarders = {}
                old = self._proxy_forwarders.pop(p["id"], None)
                if old:
                    old.stop()
                self._proxy_forwarders[p["id"]] = forwarder
                flags.append(f"--proxy-server=http://127.0.0.1:{forwarder.local_port}")
            else:
                if scheme not in ("http", "https"):
                    scheme = "http"
                flags.append(f"--proxy-server={scheme}://{proxy.get('host')}:{proxy.get('port')}")
                auth_ext_dir = proxy_auth_extension_dir(proxy, p["id"])
        ext_dirs = []
        for e in self.data.get("extensions", []):
            assigned = e.get("id") in (p.get("extensions") or []) or e.get("profiles") == "all"
            if e.get("enabled") and assigned and e.get("path") and Path(e["path"]).exists():
                ext_dirs.append(str(e["path"]))
        if auth_ext_dir and auth_ext_dir not in ext_dirs:
            ext_dirs.append(auth_ext_dir)
        if ext_dirs:
            flags += ["--disable-extensions-except=" + ",".join(ext_dirs),
                      "--load-extension=" + ",".join(ext_dirs)]
        # The dialog saves this as "startup"; older profiles may use
        # "start_url". Honour both so the chosen page really opens.
        start_url = str(p.get("startup") or p.get("start_url") or "about:blank")
        try:
            env = dict(os.environ, GOOGLE_API_KEY="no", GOOGLE_DEFAULT_CLIENT_ID="no",
                       GOOGLE_DEFAULT_CLIENT_SECRET="no")
            proc = subprocess.Popen([str(ENGINE_EXE)] + flags + [start_url], env=env,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception as e:
            self.notify("Profile could not open", str(e), icon="warning", timeout=12000)
            return False
        self._running[p["id"]] = proc
        p["status"] = "Running"; p["last_opened"] = now()
        save_data(self.data); self.refresh_all()
        self.notify("Profile opened", f'"{p["name"]}" is running on the Orbit Browser engine.', icon="profile")
        if not hasattr(self, "_proc_timer"):
            self._proc_timer = QTimer(self); self._proc_timer.timeout.connect(self.poll_running_profiles)
            self._proc_timer.start(2000)
        return True

    # ---------- bulk open: selected profiles, 10 second gap, unlimited ----------
    def _row_checkbox(self, row):
        holder = self.profile_table.cellWidget(row, 0)
        return holder.findChild(OrbitCheckBox) if holder else None

    def _apply_row_selected_style(self, row, checked):
        t = self.profile_table
        soft = tc("soft")
        for c in range(t.columnCount()):
            item = t.item(row, c)
            if item is not None:
                item.setBackground(QBrush(QColor(soft)) if checked else QBrush())
            wdg = t.cellWidget(row, c)
            if wdg is not None:
                wdg.setObjectName("selCell")
                # Scoped to the holder only: an unscoped sheet cascaded into
                # row buttons/labels and washed them out with borders.
                # Selected: soft theme wash + a thin red accent line on the
                # profile-name box (middle of the row).
                if checked and c == 4:
                    wdg.setStyleSheet(
                        f"#selCell {{ background: {soft};"
                        " border-left: 3px solid #dc2626;"
                        " border-bottom: 2px solid #dc2626; }")
                elif checked:
                    wdg.setStyleSheet(f"#selCell {{ background: {soft}; }}")
                else:
                    wdg.setStyleSheet("#selCell { background: transparent; }")

    def _update_selection_label(self):
        n = len(self.selected_profile_ids())
        if hasattr(self, "bulk_status") and not getattr(self, "_bulk_queue", None):
            self.bulk_status.setText(f"{n} profile(s) selected" if n else "")
        if hasattr(self, "bulk_open_btn"):
            self.bulk_open_btn.setText(f"Open Selected ({n})" if n else "Open Selected")

    def _set_row_checked(self, row, checked):
        cb = self._row_checkbox(row)
        if cb is None:
            return
        cb.blockSignals(True); cb.setChecked(bool(checked)); cb.blockSignals(False)
        cb.update()
        self._apply_row_selected_style(row, bool(checked))
        self._update_selection_label()

    def _profile_row_clicked(self, row, col):
        if col == 7:  # Operation buttons do their own job
            return
        cb = self._row_checkbox(row)
        if cb is not None:
            self._set_row_checked(row, not cb.isChecked())

    def toggle_select_all(self):
        t = self.profile_table
        boxes = [self._row_checkbox(i) for i in range(t.rowCount())]
        boxes = [b for b in boxes if b is not None]
        target = not (boxes and all(b.isChecked() for b in boxes))
        for i in range(t.rowCount()):
            self._set_row_checked(i, target)

    def selected_profile_ids(self):
        t = self.profile_table
        ids = []
        for i in range(t.rowCount()):
            cb = self._row_checkbox(i)
            if cb is not None and cb.isChecked():
                pid = cb.property("profile_id")
                if pid:
                    ids.append(pid)
        return ids

    def bulk_open_selected(self):
        ids = self.selected_profile_ids()
        if not ids:
            orbit_info(self, "Open Selected",
                       "Pehle profiles select karo (checkbox), phir Open Selected dabao.\n\n"
                       "Selected profiles ek ek karke khulengi — har profile ke baad "
                       "10 second ka gap. Bulk ki koi limit nahi hai.")
            return
        if not self.require_engine("open"):
            return
        queue = getattr(self, "_bulk_queue", None)
        if queue:
            queue.extend(pid for pid in ids if pid not in queue)
            self.notify("Added to bulk queue",
                        f"{len(ids)} profile(s) queue mein add ho gayi. "
                        f"Total waiting: {len(queue)}.", icon="play")
            self._update_bulk_ui()
            return
        self._bulk_queue = list(ids)
        self._bulk_total = len(ids)
        self._bulk_done = 0
        limits = self.plan_limits()
        remaining_note = ""
        if not self.is_owner_account() and limits["opens"] >= 0:
            used = int(self.today_usage().get("opens", 0))
            remaining_note = (f" Openings: {used} used, "
                              f"{max(0, limits['opens'] - used)} of {limits['opens']} left "
                              "in this 24-hour window.")
        self.notify("Bulk open started",
                    f"{len(ids)} profile(s) khulengi — pehli abhi, phir har profile "
                    "10 second gap ke baad." + remaining_note,
                    icon="play", timeout=8000)
        self._bulk_next()

    def _update_bulk_ui(self, waiting_seconds=0):
        queue = getattr(self, "_bulk_queue", []) or []
        if hasattr(self, "bulk_cancel_btn"):
            self.bulk_cancel_btn.setVisible(bool(queue))
        if hasattr(self, "bulk_status"):
            if queue:
                self.bulk_status.setText(
                    f"Bulk queue: {getattr(self, '_bulk_done', 0)}/{getattr(self, '_bulk_total', 0)} opened"
                    + (f" · next profile in {waiting_seconds}s" if waiting_seconds else "")
                    + f" · {len(queue)} waiting")
            else:
                self.bulk_status.setText("")

    def cancel_bulk_queue(self):
        queue = getattr(self, "_bulk_queue", []) or []
        self._bulk_queue = []
        if hasattr(self, "_bulk_timer"):
            self._bulk_timer.stop()
        self._update_bulk_ui()
        self.notify("Bulk queue cancelled",
                    f"{len(queue)} waiting profile(s) nahi khulengi. "
                    "Jo profiles khul chuki hain wo chalti rahengi.", icon="warning")

    def _bulk_next(self):
        queue = getattr(self, "_bulk_queue", []) or []
        if not queue:
            self._update_bulk_ui()
            if getattr(self, "_bulk_total", 0):
                self.notify("Bulk open complete",
                            f"{self._bulk_done} of {self._bulk_total} profile(s) opened.",
                            icon="check", timeout=7000)
                self._bulk_total = 0; self._bulk_done = 0
            return
        # Account limit normal lagti hai: limit hit ho to queue ruk jati hai,
        # baqi profiles 24 hours ke baad khulengi. Owner unlimited hai.
        limits = self.plan_limits()
        if (not self.is_owner_account() and limits["opens"] >= 0
                and int(self.today_usage().get("opens", 0)) >= limits["opens"]):
            waiting = len(queue)
            self._bulk_queue = []
            self._update_bulk_ui()
            self.notify("Daily openings limit reached",
                        f"{limits['opens']} openings used in 24 hours. "
                        f"{waiting} profile(s) queue mein reh gayi — "
                        f"limit {self.usage_reset_hours_left()} hours baad reset hogi, "
                        "phir dobara Open Selected dabana.",
                        icon="warning", timeout=10000)
            self.show_upgrade_popup("opens", int(self.today_usage().get("opens", 0)),
                                    limits["opens"])
            self._bulk_total = 0; self._bulk_done = 0
            return
        pid = queue.pop(0)
        profile = next((p for p in self.data["profiles"] if p["id"] == pid), None)
        opened = False
        if profile is not None and not self.profile_running(profile):
            # Owner ke liye bulk queue daily openings limit par nahi rukti;
            # count phir bhi har open par sahi barhta hai.
            opened = bool(self.open_profile(
                profile, bypass_open_limit=self.is_owner_account()))
        elif profile is not None:
            opened = True  # already running
        if opened:
            self._bulk_done = getattr(self, "_bulk_done", 0) + 1
        self._update_bulk_ui(waiting_seconds=10 if queue else 0)
        if queue:
            if not hasattr(self, "_bulk_timer"):
                self._bulk_timer = QTimer(self)
                self._bulk_timer.setSingleShot(True)
                self._bulk_timer.timeout.connect(self._bulk_next)
            self._bulk_timer.start(10000)  # 10 second gap, hamesha
        else:
            self._bulk_next()

    def profile_running(self, p):
        proc = getattr(self, "_running", {}).get(p["id"])
        return proc is not None and proc.poll() is None

    def close_profile(self, p):
        """Close button: band karo, session server par save hoga (poll mein)."""
        proc = getattr(self, "_running", {}).get(p["id"])
        if proc is None or proc.poll() is not None:
            p["status"] = "Ready"; save_data(self.data); self.refresh_all()
            return
        self.notify("Closing profile", f'"{p["name"]}" is closing…', icon="profile", timeout=4000)
        # Graceful close first (WM_CLOSE to the browser window tree) so
        # Chromium flushes cookies to disk before harvest/sync. A hard
        # terminate loses cookies that were only in memory.
        graceful = False
        if sys.platform.startswith("win"):
            try:
                # WM_CLOSE to the browser's own windows: Chromium then
                # flushes cookies/session to disk and exits cleanly.
                # (taskkill /T fails on Chromium child processes.)
                import ctypes
                from ctypes import wintypes
                user32 = ctypes.windll.user32
                sent = []
                @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
                def _cb(hwnd, _lparam):
                    pid = wintypes.DWORD()
                    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                    if pid.value == proc.pid:
                        if user32.PostMessageW(hwnd, 0x0010, 0, 0):  # WM_CLOSE
                            sent.append(hwnd)
                    return True
                user32.EnumWindows(_cb, 0)
                graceful = bool(sent)
            except Exception:
                graceful = False
        if not graceful:
            proc.terminate()
        else:
            def _force_if_stuck(pid=p["id"], proc=proc):
                if proc.poll() is None:
                    proc.terminate()
            QTimer.singleShot(10000, _force_if_stuck)
        # poll_running_profiles (2s timer) will harvest + save to server
        # and refresh the row back to Open. Nudge it sooner:
        QTimer.singleShot(900, self.poll_running_profiles)
        QTimer.singleShot(2400, self.poll_running_profiles)

    def poll_running_profiles(self):
        for pid, proc in list(getattr(self, "_running", {}).items()):
            if proc.poll() is not None:
                del self._running[pid]
                forwarder = getattr(self, "_proxy_forwarders", {}).pop(pid, None)
                if forwarder:
                    forwarder.stop()
                freed = clear_profile_cache(pid) if self.data.get("settings", {}).get("auto_clear_cache", True) else 0
                for p in self.data["profiles"]:
                    if p["id"] == pid:
                        p["status"] = "Ready"
                        saved_at = harvest_profile_session(p, getattr(self, "_sync_key", None))
                        note = (f'"{p["name"]}" closed. Cache deleted: {fmt_bytes(freed)}. '
                                "Cookies and settings kept.")
                        if self.is_server_user() and saved_at:
                            note += " Saving encrypted session to server…"
                            def _done(result, name=p["name"]):
                                if result.get("ok"):
                                    self.notify("Saved to server",
                                                f'"{name}" settings and encrypted session are saved '
                                                "in your account. Open it again and the same profile returns.",
                                                icon="check", timeout=8000)
                                else:
                                    self.notify("Server save failed",
                                                str(result.get("error") or "Session kept on this PC."),
                                                icon="warning", timeout=8000)
                            self._sync_async(lambda p=p: self.sync_up([p]), _done)
                        elif self.is_server_user():
                            self._sync_async(lambda p=p: self.sync_up([p]))
                        self.notify("Profile closed", note, icon="cache", timeout=8000)
                save_data(self.data); self.refresh_all(); self.refresh_storage()

    def delete_profile(self, p):
        if not orbit_question(self, "Delete Profile", f'Move "{p["name"]}" to the Recycle Bin?'):
            return
        self.data["profiles"] = [x for x in self.data["profiles"] if x["id"] != p["id"]]
        clear_cache(p["id"])  # minimal space: cache goes, profile can still be restored
        if self.is_server_user():
            self._sync_async(lambda p=dict(p): self.sync_delete(p))
        p = dict(p); p["deleted"] = now(); self.data["recycle"].insert(0, p)
        save_data(self.data); self.refresh_all()
        self.notify("Profile deleted",
                    f'"{p["name"]}" moved to the Recycle Bin. You can restore it from there.',
                    icon="deleted")

    def logout_profile(self, p):
        """Log the ID out of this profile, clearly and safely.

        Confirm first. If the profile is open it is closed first, then
        its saved cookies/session/login data on this PC are cleared.
        The profile itself is NOT deleted: name, group, tag, fingerprint
        and proxy stay, and it can be opened and logged in again."""
        running = (getattr(self, "_running", {}).get(p["id"]) is not None
                   and self._running[p["id"]].poll() is None)
        message = (f'Log the ID out of "{p["name"]}"?\n\n'
                   "Saved cookies, session and login data for this profile "
                   "will be cleared from this PC and from the server. "
                   "Next time this profile opens, "
                   "the ID will need to log in again.\n\n"
                   "The profile will NOT be deleted — its name, group, "
                   "fingerprint and proxy settings stay.")
        if running:
            message += "\n\nThis profile is open right now, so it will be closed first."
        if not orbit_question(self, "Log Out ID", message, yes_text="Yes, Log Out"):
            return False
        if running:
            proc = self._running.pop(p["id"], None)
            forwarder = getattr(self, "_proxy_forwarders", {}).pop(p["id"], None)
            if forwarder:
                forwarder.stop()
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=6)
                except Exception:
                    proc.kill()
                    try: proc.wait(timeout=3)
                    except Exception: pass
            # Give the browser a moment to release cookie files.
            for _ in range(10):
                if not (PROFILES_DIR / str(p["id"]) / "Default" / "Network" / "Cookies").exists():
                    break
                time.sleep(0.2)
        freed, failed = clear_profile_session(p["id"])
        if failed:
            # One short retry in case a file was still being released.
            time.sleep(0.6)
            freed2, failed = clear_profile_session(p["id"])
            freed += freed2
        if failed:
            orbit_warning(self, "Log Out ID",
                          "Some saved session files could not be cleared because "
                          "they are still in use. Close the profile fully, then "
                          "press Logout again.")
            return False
        for name_ in ("_orbit_session.enc.json", "_orbit_session.json"):
            try: (PROFILES_DIR / str(p["id"]) / name_).unlink(missing_ok=True)
            except OSError: pass
        target = None
        for x in self.data["profiles"]:
            if x["id"] == p["id"]:
                x["cookie"] = ""; x["password"] = ""; x["twofa"] = ""
                x["status"] = "Ready"; x["logged_out_at"] = int(time.time() * 1000)
                target = x
        save_data(self.data); self.refresh_all(); self.refresh_storage()
        if self.is_server_user() and target is not None:
            self._sync_async(lambda t=target: self.sync_up([t], force_empty_ids=(t["id"],)))
        self.notify("ID logged out",
                    f'"{p["name"]}" is logged out. Saved session cleared '
                    f'({fmt_bytes(freed)})'
                    + (" on this PC and on the server. " if self.is_server_user() else ". ")
                    + "The profile is kept — open it to log in again.",
                    icon="logout", timeout=8000)
        return True

    def add_named(self, key, title, label):
        kind = "Group" if key == "groups" else "Tag"
        dlg, body, foot = styled_dialog(
            self, title, f"Create a new {kind.lower()} to organise your profiles.")
        lab = QLabel(label); lab.setObjectName("fieldLabel"); body.addWidget(lab)
        edit = QLineEdit(); edit.setPlaceholderText(f"Enter {label.lower()}")
        edit.setMinimumHeight(46); body.addWidget(edit)
        cancel = btn("Cancel"); cancel.setMinimumHeight(46); cancel.setMinimumWidth(120)
        cancel.clicked.connect(dlg.reject)
        save = btn(f"Add {kind}", hero=True, icon="plus"); save.setMinimumWidth(170)
        def do():
            name = edit.text().strip()
            if name and name not in self.data[key]:
                self.data[key].append(name); save_data(self.data); self.refresh_all()
                self.notify(f"{kind} added", f'"{name}" is ready to use.', icon="group")
            dlg.accept()
        save.clicked.connect(do); edit.returnPressed.connect(do)
        foot.addWidget(cancel); foot.addWidget(save, 1)
        edit.setFocus(); dlg.exec()

    def delete_named(self, key, name):
        if not orbit_question(self, "Delete", f'Delete "{name}"?'): return
        self.data[key] = [x for x in self.data[key] if x != name]
        save_data(self.data); self.refresh_all()

    def form_dialog(self, title, fields):
        subs = {"Add Proxy": "Save a proxy here, then assign it to any profile.",
                "Add Extension": "The extension will load inside assigned profiles.",
                "Add Member": "Add a team member to your workspace."}
        dlg, body, foot = styled_dialog(self, title, subs.get(title, ""))
        edits = {}
        for key, label in fields:
            lab = QLabel(label); lab.setObjectName("fieldLabel"); body.addWidget(lab)
            edit = QLineEdit(); edit.setPlaceholderText(label)
            edit.setMinimumHeight(46); body.addWidget(edit)
            edits[key] = edit
        cancel = btn("Cancel"); cancel.setMinimumHeight(46); cancel.setMinimumWidth(120)
        cancel.clicked.connect(dlg.reject)
        save = btn(title, hero=True, icon="check"); save.setMinimumWidth(180)
        result = {}
        def do():
            result.update({k: v.text().strip() for k, v in edits.items()}); dlg.accept()
        save.clicked.connect(do)
        foot.addWidget(cancel); foot.addWidget(save, 1)
        if edits:
            next(iter(edits.values())).setFocus()
        return result if dlg.exec() == QDialog.DialogCode.Accepted else None

    def add_proxy(self):
        r = self.form_dialog("Add Proxy", [("name", "Name"), ("type", "Type (HTTP/SOCKS5)"), ("host", "Host / IP"), ("port", "Port")])
        if r and r["name"]:
            self.data["proxies"].append(r); save_data(self.data); self.refresh_all()
            self.notify("Proxy added", f'"{r["name"]}" is saved and ready to assign.', icon="proxy")

    def add_extension(self):
        r = self.form_dialog("Add Extension", [("name", "Extension Name"), ("version", "Version"), ("description", "Description"), ("path", "Extension Folder Path (optional)")])
        if r and r["name"]:
            r.update({"id": "ext-" + uuid.uuid4().hex[:8], "enabled": True,
                      "version": r.get("version") or "1.0.0", "profiles": "all"})
            self.data["extensions"].append(r); save_data(self.data); self.refresh_all()
            self.notify("Extension added",
                        f'"{r["name"]}" is applied to all profiles and loads when a profile opens.',
                        icon="extension", timeout=6000)

    def assign_extension(self, idx):
        """Assign an extension: pick profiles one by one, or one click on
        All Profiles selects every profile."""
        e = self.data["extensions"][idx]
        t = getattr(self, "theme", None) or _CURRENT_THEME
        dlg, lay, foot = styled_dialog(
            self, f'Assign "{e["name"]}"',
            "Choose which profiles load this extension when they open. "
            "Tick profiles one by one, or select All Profiles.", width=540)
        lab = QLabel("APPLY THIS EXTENSION TO"); lab.setObjectName("fieldLabel")
        lay.addWidget(lab)

        checks = {}
        state = {"all": e.get("profiles") == "all"}

        all_btn = btn("", soft=True, icon="profiles")
        all_btn.setMinimumHeight(52)
        lay.addWidget(all_btn)

        scroll = QScrollArea(); scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.Shape.NoFrame)
        scroll.setMaximumHeight(320)
        list_w = QWidget(); list_lay = QVBoxLayout(list_w)
        list_lay.setContentsMargins(2, 2, 2, 2); list_lay.setSpacing(8)
        platform_colors = {"Facebook": "#1877f2", "Google": "#ea4335",
                           "TikTok": "#111827", "Instagram": "#d62976",
                           "Blank Page": "#64748b"}
        if not self.data["profiles"]:
            empty = QLabel("No profiles yet — create a profile first.")
            empty.setObjectName("muted"); list_lay.addWidget(empty)
        for prof in self.data["profiles"]:
            row = QFrame(); row.setObjectName("assignRow")
            rl = QHBoxLayout(row); rl.setContentsMargins(10, 6, 14, 6); rl.setSpacing(10)
            cb = OrbitCheckBox(); cb.setFixedSize(40, 40)
            cb.setChecked(state["all"] or prof["id"] in (e.get("profiles") or []))
            checks[prof["id"]] = cb
            rl.addWidget(cb)
            plat = prof.get("platform", "Blank Page")
            av = QLabel(plat[:1].upper()); av.setFixedSize(34, 34)
            av.setAlignment(Qt.AlignmentFlag.AlignCenter)
            av.setStyleSheet(f"background:{platform_colors.get(plat, '#64748b')};"
                             "color:white;border-radius:10px;font-weight:800;")
            rl.addWidget(av)
            vt = QVBoxLayout(); vt.setSpacing(0)
            nm = QLabel(prof["name"])
            nm.setStyleSheet("font-weight:800;background:transparent;")
            sub = QLabel(f"{plat} · {prof.get('group', '')}")
            sub.setObjectName("muted")
            sub.setStyleSheet("font-size:11px;background:transparent;")
            vt.addWidget(nm); vt.addWidget(sub); rl.addLayout(vt, 1)
            row.setCursor(Qt.CursorShape.PointingHandCursor)
            for wdg in (av, nm, sub):
                wdg.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
            row.mousePressEvent = lambda _ev, cb=cb: cb.setChecked(not cb.isChecked())
            list_lay.addWidget(row)
            cb.toggled.connect(lambda _c: refresh_state())
        list_lay.addStretch()
        scroll.setWidget(list_w)
        lay.addWidget(scroll)

        count_lab = QLabel(""); count_lab.setObjectName("muted")
        count_lab.setStyleSheet("font-size:12px;font-weight:700;background:transparent;")
        lay.addWidget(count_lab)

        def refresh_state():
            total = len(checks)
            chosen = sum(1 for cb in checks.values() if cb.isChecked())
            state["all"] = total > 0 and chosen == total
            all_btn.setText("✓  All Profiles — selected" if state["all"]
                            else f"All Profiles  ({total})")
            all_btn.setProperty("primary", state["all"])
            all_btn.setProperty("hero", state["all"])
            all_btn.setProperty("soft", not state["all"])
            all_btn.style().unpolish(all_btn); all_btn.style().polish(all_btn)
            refresh_button_icon(all_btn)
            for row in list_w.findChildren(QFrame, "assignRow"):
                row.setStyleSheet(
                    f"#assignRow {{ background: white; border: 1px solid {t['line']};"
                    " border-radius: 14px; }")
            count_lab.setText(
                f"All {total} profile(s) selected — this extension will load in every profile."
                if state["all"] else
                f"{chosen} of {total} profile(s) selected.")

        def select_all():
            target = not state["all"]
            for cb in checks.values():
                cb.blockSignals(True); cb.setChecked(target); cb.blockSignals(False)
                cb.update()
            refresh_state()

        all_btn.clicked.connect(select_all)
        refresh_state()

        cancel = btn("Cancel"); cancel.setMinimumHeight(46); cancel.setMinimumWidth(120)
        cancel.clicked.connect(dlg.reject)
        save = btn("Save Assignment", hero=True, icon="check"); save.setMinimumWidth(200)
        foot.addWidget(cancel); foot.addWidget(save, 1)
        def do():
            if state["all"]:
                e["profiles"] = "all"
                for prof in self.data["profiles"]:
                    prof.setdefault("extensions", [])
                    if e["id"] not in prof["extensions"]:
                        prof["extensions"].append(e["id"])
            else:
                e["profiles"] = [pid for pid, cb in checks.items() if cb.isChecked()]
                for prof in self.data["profiles"]:
                    prof.setdefault("extensions", [])
                    if prof["id"] in e["profiles"] and e["id"] not in prof["extensions"]:
                        prof["extensions"].append(e["id"])
                    if prof["id"] not in e["profiles"] and e["id"] in prof["extensions"]:
                        prof["extensions"].remove(e["id"])
            save_data(self.data); self.refresh_all(); dlg.accept()
            self.notify("Extension assigned",
                        f'"{e["name"]}" now applies to '
                        + ("all profiles." if state["all"]
                           else f"{len(e['profiles'])} profile(s)."),
                        icon="extension")
        save.clicked.connect(do); dlg.exec()

    def remove_extension(self, idx):
        e = self.data["extensions"][idx]
        if not orbit_question(self, "Remove Extension", f'Remove "{e["name"]}" from Orbit Browser and from all profiles?'):
            return
        for p in self.data["profiles"] + self.data["recycle"]:
            if e.get("id") in (p.get("extensions") or []):
                p["extensions"].remove(e["id"])
        del self.data["extensions"][idx]; save_data(self.data); self.refresh_all()
        self.notify("Extension removed", f'"{e["name"]}" has been removed from all profiles.', icon="extension")

    def add_member(self):
        r = self.form_dialog("Add Member", [("name", "Name"), ("email", "Email"),
                                            ("password", "Password for member login (min 6)"),
                                            ("role", "Role (Administrator/Director/Staff)")])
        if not (r and r["name"] and r.get("email")):
            return
        r["role"] = r["role"] or "Staff"
        if self.is_server_user():
            if len(r.get("password") or "") < 6:
                orbit_warning(self, "Add Member",
                              "Please set a password of at least 6 characters. "
                              "The member will sign in with this email and password.")
                return
            status, resp = server_request(
                "POST", "/api/team/members",
                {"name": r["name"], "email": r["email"], "password": r["password"]},
                token=self.server_token())
            if not resp.get("ok"):
                orbit_warning(self, "Add Member", resp.get("error") or "Member could not be added.")
                return
            self.sync_down()
        self.data["team"] = [m for m in self.data["team"] if m.get("email") != r["email"]]
        self.data["team"].append({"name": r["name"], "email": r["email"], "role": r["role"]})
        save_data(self.data); self.refresh_all()
        self.notify("Team member added",
                    f'{r["name"]} can now sign in with {r["email"]} and the password you set.',
                    icon="team", timeout=7000)

    # ---------- refresh ----------
    def row_buttons(self, table, row, col, buttons):
        holder = QWidget(); lay = QHBoxLayout(holder); lay.setContentsMargins(6, 2, 6, 2); lay.setSpacing(7)
        for entry in buttons:
            text, fn, primary, danger = entry[:4]
            icon = entry[4] if len(entry) > 4 else None
            b = btn(text, primary=primary, danger=danger, icon=icon)
            b.setMinimumHeight(34); b.clicked.connect(fn)
            b.setStyleSheet(b.styleSheet() + "QPushButton { padding: 5px 7px; font-size: 12px; }"); b.setIconSize(QSize(16, 16))
            if "Settings" in text:
                b.setMinimumWidth(74)
                b.setToolTip("Profile Settings — change name, group, fingerprint and proxy")
            elif text == "Open":
                b.setMinimumWidth(58)
                b.setToolTip("Open this profile")
            elif text == "Close":
                b.setMinimumWidth(58)
                b.setToolTip("Close this profile — session saves to your account")
            elif text == "Delete":
                b.setMinimumWidth(64)
                b.setToolTip("Delete profile (move to Recycle Bin)")
            elif text == "":
                b.setFixedWidth(34)
            lay.addWidget(b)
        lay.addStretch(); table.setCellWidget(row, col, holder)

    def _proxy_is_set(self, p):
        pd = p.get("proxy_detail") or {}
        return bool(str(pd.get("host") or "").strip()
                    and str(pd.get("type") or "") not in ("", "No proxy"))

    def _proxy_cell(self, p):
        """Proxy column: set proxy = ON/OFF pill toggle under the proxy
        text; no proxy = styled Set Proxy button opening the form."""
        holder = QWidget(); lay = QVBoxLayout(holder)
        lay.setContentsMargins(6, 4, 6, 4); lay.setSpacing(2)
        if self._proxy_is_set(p):
            pd = p.get("proxy_detail") or {}
            on = bool(p.get("proxy_enabled", True))
            lab = QLabel(f"{pd.get('type','HTTP')} {pd.get('host','')}:{pd.get('port','')}")
            lab.setStyleSheet("font-size:11px;font-weight:700;background:transparent;")
            lab.setToolTip(lab.text() + (" — proxy ON" if on else " — proxy OFF (profile opens without proxy)"))
            lay.addWidget(lab)
            toggle = OrbitToggle("Proxy")
            toggle.setFixedHeight(34)
            toggle.blockSignals(True); toggle.setChecked(on); toggle.blockSignals(False)
            toggle.setToolTip("Turn this profile's proxy on or off")
            def _flip(checked, p=p, lab=lab):
                p["proxy_enabled"] = bool(checked)
                save_data(self.data)
                pd2 = p.get("proxy_detail") or {}
                lab.setToolTip(f"{pd2.get('type','HTTP')} {pd2.get('host','')}:{pd2.get('port','')}"
                               + (" — proxy ON" if checked else " — proxy OFF (profile opens without proxy)"))
                if self.is_server_user():
                    self._sync_async(lambda p=p: self.sync_up([p]))
            toggle.toggled.connect(_flip)
            lay.addWidget(toggle)
        else:
            lab = QLabel("No proxy")
            lab.setObjectName("muted")
            lab.setStyleSheet("font-size:11px;font-weight:700;background:transparent;")
            lay.addWidget(lab)
            set_btn = btn("Set Proxy", soft=True, icon="proxy")
            set_btn.setMinimumHeight(32)
            set_btn.setStyleSheet(set_btn.styleSheet() +
                                  "QPushButton { padding: 4px 7px; font-size: 12px; }"); set_btn.setIconSize(QSize(15, 15))
            set_btn.clicked.connect(lambda _=False, p=p: self.set_profile_proxy(p))
            lay.addWidget(set_btn)
        return holder

    def set_profile_proxy(self, p):
        """Styled Set Proxy form from the profile row."""
        dlg, body, foot = styled_dialog(
            self, "Set Proxy",
            f"Add a proxy for \"{p.get('name','')}\". It can be switched on or off "
            "from the profile list at any time.", width=500)
        pd = p.get("proxy_detail") or {}
        type_cb = OrbitComboBox(); type_cb.addItems(["HTTP", "HTTPS", "SOCKS5"])
        if pd.get("type") in ("HTTP", "HTTPS", "SOCKS5"):
            type_cb.setCurrentText(pd["type"])
        fields = {}
        for label, widget in [("Proxy Type", type_cb)]:
            lab = QLabel(label); lab.setObjectName("fieldLabel"); body.addWidget(lab)
            body.addWidget(widget)
        for key, label, secret in [("host", "Host / IP", False), ("port", "Port", False),
                                   ("username", "Proxy Username (optional)", False),
                                   ("password", "Proxy Password (optional)", True)]:
            lab = QLabel(label); lab.setObjectName("fieldLabel"); body.addWidget(lab)
            edit = QLineEdit(str(pd.get(key, "") or "") if pd.get("type") != "No proxy" else "")
            edit.setPlaceholderText(label); edit.setMinimumHeight(46)
            if secret:
                edit.setEchoMode(QLineEdit.EchoMode.Password)
            body.addWidget(edit); fields[key] = edit
        cancel = btn("Cancel"); cancel.setMinimumHeight(46); cancel.setMinimumWidth(120)
        cancel.clicked.connect(dlg.reject)
        save = btn("Save Proxy", hero=True, icon="check"); save.setMinimumWidth(180)
        def do():
            host = fields["host"].text().strip(); port = fields["port"].text().strip()
            if not host or not port:
                orbit_warning(dlg, "Set Proxy", "Please enter the proxy host and port.")
                return
            p["proxy_detail"] = {"type": type_cb.currentText(), "host": host, "port": port,
                                 "username": fields["username"].text().strip(),
                                 "password": fields["password"].text()}
            p["proxy"] = f"{type_cb.currentText()} {host}:{port}"
            p["proxy_enabled"] = True
            if not any(str(x.get("type")) == type_cb.currentText()
                       and str(x.get("host")) == host
                       and str(x.get("port")) == port for x in self.data["proxies"]):
                self.data["proxies"].append({"name": f"{p['name']} proxy",
                                              "type": type_cb.currentText(),
                                              "host": host, "port": port})
            save_data(self.data); self.refresh_all(); dlg.accept()
            if self.is_server_user():
                self._sync_async(lambda p=p: self.sync_up([p]))
            self.notify("Proxy set", f'Proxy saved for "{p["name"]}" and switched ON.',
                        icon="proxy")
        save.clicked.connect(do)
        foot.addWidget(cancel); foot.addWidget(save, 1)
        fields["host"].setFocus()
        dlg.exec()

    def _clear_table_widgets(self, t):
        """Remove old cell widgets before rebuilding rows — otherwise the
        previous row buttons stay visible as ghosts over other columns."""
        for r in range(t.rowCount()):
            for c in range(t.columnCount()):
                wdg = t.cellWidget(r, c)
                if wdg is not None:
                    t.removeCellWidget(r, c)
                    wdg.hide(); wdg.deleteLater()

    def refresh_all(self):
        self.refresh_profiles(); self.refresh_simple()

    def refresh_profiles(self):
        if not hasattr(self, "profile_table"): return
        q = self.search.text().strip().lower() if hasattr(self, "search") else ""
        gf = self.group_filter.currentText() if hasattr(self, "group_filter") else "All Groups"
        rows = [p for p in self.data["profiles"]
                if (q in p["name"].lower() or q in p.get("group", "").lower() or q in p.get("proxy", "").lower())
                and (gf == "All Groups" or p.get("group") == gf)]
        platform_colors = {"Facebook": "#1877f2", "Google": "#ea4335", "TikTok": "#111827",
                           "Instagram": "#d62976", "Pinterest": "#e60023", "Amazon": "#f59e0b",
                           "Twitter": "#000000", "Blank Page": "#64748b"}
        t = self.profile_table; self._clear_table_widgets(t); t.setRowCount(len(rows))
        for i, p in enumerate(rows):
            t.setRowHeight(i, 66)
            chk = OrbitCheckBox(); chk.setProperty("profile_id", p["id"])
            chk.setToolTip("Select profile")
            chk.toggled.connect(lambda checked, r=i: (self._apply_row_selected_style(r, checked),
                                                      self._update_selection_label()))
            holder = QWidget(); hl0 = QHBoxLayout(holder)
            hl0.setContentsMargins(0, 0, 0, 0); hl0.setAlignment(Qt.AlignmentFlag.AlignCenter)
            hl0.addWidget(chk); t.setCellWidget(i, 0, holder)
            # Empty item behind the widget so row selection/clicks still work.
            t.setItem(i, 0, QTableWidgetItem(""))
            set_cell(t, i, 1, f"{i+1:02d}"); set_cell(t, i, 2, p.get("group", ""))
            if p.get("tag"):
                pill = QLabel(p["tag"]); pill.setObjectName("tagPill"); pill.setAlignment(Qt.AlignmentFlag.AlignCenter)
                pill.setMinimumWidth(54); pill.setAlignment(Qt.AlignmentFlag.AlignCenter)
                holder = QWidget(); hl = QHBoxLayout(holder); hl.setContentsMargins(9,12,9,12); hl.addWidget(pill); hl.addStretch()
                holder.setCursor(Qt.CursorShape.PointingHandCursor)
                holder.mousePressEvent = lambda e, r=i: self._profile_row_clicked(r, 3)
                pill.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
                t.setCellWidget(i, 3, holder)
            else:
                set_cell(t, i, 3, "—")
            cell = QWidget(); cl = QHBoxLayout(cell); cl.setContentsMargins(2,6,2,6); cl.setSpacing(8)
            plat = p.get("platform", "Blank Page")
            av = QLabel(plat[:1].upper()); av.setFixedSize(32,32); av.setAlignment(Qt.AlignmentFlag.AlignCenter)
            av.setStyleSheet(f"background:{platform_colors.get(plat,'#64748b')};color:white;border-radius:10px;font-weight:800;")
            av.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
            cl.addWidget(av)
            vt = QVBoxLayout(); vt.setSpacing(0)
            nm = QLabel(p["name"]); nm.setStyleSheet("font-size:13px;font-weight:700;background:transparent;"); nm.setWordWrap(False)
            sub = QLabel(f"{plat} · " + ("Running now" if self.profile_running(p)
                                           else (p.get('username') or 'no username'))); sub.setObjectName("muted"); sub.setStyleSheet("font-size:8px;background:transparent;"); sub.setWordWrap(False)
            nm.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
            sub.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
            vt.addWidget(nm); vt.addWidget(sub); cl.addLayout(vt); cl.addStretch()
            cell.setCursor(Qt.CursorShape.PointingHandCursor)
            cell.mousePressEvent = lambda e, r=i: self._profile_row_clicked(r, 4)
            t.setCellWidget(i, 4, cell)
            t.setCellWidget(i, 5, self._proxy_cell(p))
            t.setItem(i, 5, QTableWidgetItem(""))
            _lo = str(p.get("last_opened") or p.get("created", ""))
            set_cell(t, i, 6, _lo.replace(" ", "\n", 1) if " " in _lo else _lo)
            running = self.profile_running(p)
            if running:
                p["status"] = "Running"
            self.row_buttons(t, i, 7, [
                (("Close", lambda _=False, p=p: self.close_profile(p), False, True, "close")
                 if running else
                 ("Open", lambda _=False, p=p: self.open_profile(p), True, False, "open")),
                ("Settings", lambda _=False, p=p: self.create_profile(existing=p), False, False, "settings"),
                ("Delete", lambda _=False, p=p: self.delete_profile(p), False, True, "trash"),
            ])
        self.profile_count.setText(f"Showing {len(rows)} of {len(self.data['profiles'])} profiles")
        self._update_selection_label()
        if hasattr(self, "pager_label"):
            self.pager_label.setText(f"Showing {len(rows)} of {len(self.data['profiles'])} profiles")
        if hasattr(self, "stat_labels"):
            vals = {"profiles": len(self.data["profiles"]), "running": sum(1 for pr in getattr(self, "_running", {}).values() if pr.poll() is None),
                    "team": len(self.data["team"]), "proxies": len(self.data["proxies"]),
                    "groups": len(self.data["groups"]), "recycle": len(self.data["recycle"])}
            for k, v in vals.items():
                if k in self.stat_labels: self.stat_labels[k].setText(str(v))
        self.refresh_usage()
        if hasattr(self, "nav_buttons"):
            counts = {0: len(self.data["profiles"]), 1: len(self.data["groups"]), 2: len(self.data["tags"]),
                      3: len(self.data["recycle"]), 4: len(self.data["proxies"]),
                      5: len(self.data["extensions"]), 6: len(self.data["team"])}
            for idx, b in self.nav_buttons:
                suffix = f"    {counts[idx]}" if idx in counts else ""
                b.setText(f"{self.sections[idx]}{suffix}")
            self._refresh_nav_icons()

    def refresh_simple(self):
        if not hasattr(self, "group_table"): return
        for _t in (self.group_table, self.tag_table, self.recycle_table,
                   self.proxy_table, self.ext_table, self.team_table):
            self._clear_table_widgets(_t)
        for table, key, field in [(self.group_table, "groups", "group"), (self.tag_table, "tags", "tag")]:
            table.setRowCount(len(self.data[key]))
            for i, name in enumerate(self.data[key]):
                table.setRowHeight(i, 46)
                count = sum(1 for p in self.data["profiles"] if p.get(field) == name)
                set_cell(table, i, 0, name); set_cell(table, i, 1, count)
                self.row_buttons(table, i, 2, [("Delete", lambda _=False, k=key, n=name: self.delete_named(k, n), False, True, "trash")])
        t = self.recycle_table; t.setRowCount(len(self.data["recycle"]))
        for i, p in enumerate(self.data["recycle"]):
            t.setRowHeight(i, 46)
            set_cell(t, i, 0, p["name"]); set_cell(t, i, 1, p.get("group", "")); set_cell(t, i, 2, p.get("deleted", ""))
            def restore(_=False, p=p):
                self.data["recycle"] = [x for x in self.data["recycle"] if x["id"] != p["id"]]
                p.pop("deleted", None); self.data["profiles"].insert(0, p); save_data(self.data); self.refresh_all()
                if self.is_server_user():
                    self._sync_async(lambda p=p: self.sync_up([p]))
                self.notify("Profile restored", f'"{p["name"]}" is back in your Profile List.', icon="restored")
            def purge(_=False, p=p):
                if orbit_question(self, "Delete Permanently", f'Permanently delete "{p["name"]}"? This cannot be undone.'):
                    if self.is_server_user():
                        self._sync_async(lambda p=dict(p): self.sync_delete(p))
                    shutil.rmtree(PROFILES_DIR / str(p["id"]), ignore_errors=True)
                    self.data["recycle"] = [x for x in self.data["recycle"] if x["id"] != p["id"]]
                    save_data(self.data); self.refresh_all()
                    self.notify("Profile permanently deleted", f'"{p["name"]}" has been removed for good.', icon="deleted")
            self.row_buttons(t, i, 3, [("Restore", restore, True, False, "undo"), ("Delete", purge, False, True, "trash")])
        if hasattr(self, "recycle_count"):
            self.recycle_count.setText(f"Total {len(self.data['recycle'])} deleted profile(s)  •  Profiles {len(self.data['profiles'])}  •  Cache {fmt_bytes(cache_size())}")
        t = self.proxy_table; t.setRowCount(len(self.data["proxies"]))
        for i, p in enumerate(self.data["proxies"]):
            t.setRowHeight(i, 46)
            for c, k in enumerate(["name", "type", "host", "port"]): set_cell(t, i, c, p.get(k, ""))
            self.row_buttons(t, i, 4, [("Delete", lambda _=False, i=i: self.delete_item("proxies", i), False, True, "trash")])
        t = self.ext_table; t.setRowCount(len(self.data["extensions"]))
        for i, e in enumerate(self.data["extensions"]):
            t.setRowHeight(i, 46)
            set_cell(t, i, 0, e["name"]); set_cell(t, i, 1, e.get("version", ""))
            set_cell(t, i, 2, "Enabled" if e.get("enabled") else "Disabled")
            if e.get("profiles") == "all":
                applied = f"All profiles ({len(self.data['profiles'])})"
            else:
                applied = f"{len(e.get('profiles') or [])} profile(s)"
            set_cell(t, i, 3, applied)
            def toggle(_=False, i=i):
                ext = self.data["extensions"][i]
                ext["enabled"] = not ext.get("enabled")
                save_data(self.data); self.refresh_all()
                self.notify("Extension enabled" if ext["enabled"] else "Extension disabled",
                            f'"{ext["name"]}" is now {"enabled" if ext["enabled"] else "disabled"}.',
                            icon="extension")
            self.row_buttons(t, i, 4, [
                ("Disable" if e.get("enabled") else "Enable", toggle, False, False, "extension"),
                ("Assign", lambda _=False, i=i: self.assign_extension(i), False, False, "profiles"),
                ("Remove", lambda _=False, i=i: self.remove_extension(i), False, True, "trash")])
        if hasattr(self, "ext_count"):
            on = sum(1 for e in self.data["extensions"] if e.get("enabled"))
            self.ext_count.setText(f"Total {len(self.data['extensions'])} extension(s)  •  Enabled {on}  •  Disabled {len(self.data['extensions']) - on}")
        t = self.team_table; t.setRowCount(len(self.data["team"]))
        for i, m in enumerate(self.data["team"]):
            t.setRowHeight(i, 46)
            for c, k in enumerate(["name", "email", "role"]): set_cell(t, i, c, m.get(k, ""))
            self.row_buttons(t, i, 3, [("Delete", lambda _=False, i=i: self.delete_item("team", i), False, True, "trash")])

    def delete_item(self, key, idx):
        if not orbit_question(self, "Delete", "Delete this item?"): return
        del self.data[key][idx]; save_data(self.data); self.refresh_all()

def app_icon():
    for name in ("orbit.ico", "orbit.png"):
        f = BASE / name
        if f.exists():
            icon = QIcon(str(f))
            if not icon.isNull():
                return icon
    icon = QIcon()
    for size in (16, 24, 32, 48, 64, 128, 256):
        icon.addPixmap(logo_pixmap(tc("primary"), size))
    return icon

def ensure_windows_toast_branding():
    """Windows toast header par "Python" ki jagah sirf "Orbit Browser" aaye.

    Raw run mein process pythonw.exe hota hai, is liye Windows toast ka
    header backend naam dikha deta hai. Fix: process AppUserModelID
    "OrbitBrowser.App" + Start Menu shortcut (Orbit Browser.lnk) jis par
    wahi AppUserModelID, Orbit icon aur display name set ho. Windows phir
    toast ko Orbit Browser ke naam/icon se dikhata hai.
    NOTE (exe): packaged exe mein ye branding exe ke apne naam/icon/AUMID
    se lazmi aayegi; shortcut wahan installer banayega.
    Returns True if shortcut branding is in place."""
    if not sys.platform.startswith("win"):
        return False
    try:
        import ctypes
        from ctypes import wintypes
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("OrbitBrowser.App")
        appdata = os.environ.get("APPDATA") or ""
        if not appdata:
            return False
        programs = Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs"
        programs.mkdir(parents=True, exist_ok=True)
        lnk = programs / "Orbit Browser.lnk"
        marker = USER_DIR / ".toast-branding-v1"
        if lnk.exists() and marker.exists():
            return True

        class GUID(ctypes.Structure):
            _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
                        ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]
        def guid(text):
            u = uuid.UUID(text)
            return GUID(u.time_low, u.time_mid, u.time_hi_version,
                        (ctypes.c_ubyte * 8)(*u.bytes[8:]))
        class PROPERTYKEY(ctypes.Structure):
            _fields_ = [("fmtid", GUID), ("pid", wintypes.DWORD)]
        class PROPVARIANT(ctypes.Structure):
            _fields_ = [("vt", wintypes.WORD), ("r1", wintypes.WORD),
                        ("r2", wintypes.WORD), ("r3", wintypes.WORD),
                        ("ptr", ctypes.c_void_p)]

        ole32 = ctypes.windll.ole32
        ole32.CoInitialize(None)
        CLSID_ShellLink = guid("00021401-0000-0000-C000-000000000046")
        IID_IShellLinkW = guid("000214F9-0000-0000-C000-000000000046")
        IID_IPersistFile = guid("0000010B-0000-0000-C000-000000000046")
        IID_IPropertyStore = guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")
        link = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(ctypes.byref(CLSID_ShellLink), None, 1,
                                    ctypes.byref(IID_IShellLinkW), ctypes.byref(link))
        if hr != 0 or not link:
            return False
        def vcall(obj, index, restype, *argtypes):
            vtbl = ctypes.cast(obj, ctypes.POINTER(ctypes.c_void_p))[0]
            fn = ctypes.cast(ctypes.cast(vtbl, ctypes.POINTER(ctypes.c_void_p))[index],
                             ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes))
            return fn
        try:
            pythonw = Path(sys.executable)
            if pythonw.name.lower() == "python.exe":
                cand = pythonw.with_name("pythonw.exe")
                if cand.exists():
                    pythonw = cand
            # IShellLinkW: SetPath=20, SetArguments=11, SetWorkingDirectory=9,
            # SetDescription=7, SetIconLocation=17
            vcall(link, 20, ctypes.c_long, wintypes.LPCWSTR)(link, str(pythonw))
            vcall(link, 11, ctypes.c_long, wintypes.LPCWSTR)(link, f'"{BASE / "main.py"}"')
            vcall(link, 9, ctypes.c_long, wintypes.LPCWSTR)(link, str(BASE))
            vcall(link, 7, ctypes.c_long, wintypes.LPCWSTR)(link, "Orbit Browser")
            icon = BASE / "orbit.ico"
            if icon.exists():
                vcall(link, 17, ctypes.c_long, wintypes.LPCWSTR, ctypes.c_int)(link, str(icon), 0)
            # IPropertyStore on the shortcut: AppUserModelID + relaunch name/icon
            store = ctypes.c_void_p()
            qi = vcall(link, 0, ctypes.c_long, ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p))
            if qi(link, ctypes.byref(IID_IPropertyStore), ctypes.byref(store)) == 0 and store:
                fmtid = guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3")
                # pid 5 = AppUserModel_ID, 4 = RelaunchDisplayNameResource,
                # 3 = RelaunchIconResource, 2 = RelaunchCommand
                values = [(5, "OrbitBrowser.App"), (4, "Orbit Browser"),
                          (3, f"{icon},0" if icon.exists() else ""),
                          (2, f'"{pythonw}" "{BASE / "main.py"}"')]
                set_value = vcall(store, 6, ctypes.c_long,
                                  ctypes.POINTER(PROPERTYKEY), ctypes.POINTER(PROPVARIANT))
                for pid, text in values:
                    if not text:
                        continue
                    key = PROPERTYKEY(fmtid, pid)
                    buf = ctypes.create_unicode_buffer(text)
                    pv = PROPVARIANT(31, 0, 0, 0, ctypes.cast(buf, ctypes.c_void_p).value)
                    set_value(store, ctypes.byref(key), ctypes.byref(pv))
                vcall(store, 7, ctypes.c_long)(store)  # Commit
                vcall(store, 2, ctypes.c_ulong)(store)  # Release
            persist = ctypes.c_void_p()
            if qi(link, ctypes.byref(IID_IPersistFile), ctypes.byref(persist)) != 0 or not persist:
                return False
            # IPersistFile::Save = 6
            hr = vcall(persist, 6, ctypes.c_long, wintypes.LPCWSTR, wintypes.BOOL)(
                persist, str(lnk), True)
            vcall(persist, 2, ctypes.c_ulong)(persist)
            if hr != 0:
                return False
        finally:
            vcall(link, 2, ctypes.c_ulong)(link)
        marker.write_text("OrbitBrowser.App\n", encoding="utf-8")
        return lnk.exists()
    except Exception:
        return False


def main():
    if "--version" in sys.argv:
        print(APP_VERSION); return
    # Toast branding pehle: header par sirf Orbit Browser, Python nahi.
    ensure_windows_toast_branding()
    app = QApplication(sys.argv)
    app.setApplicationName("Orbit Browser")
    app.setApplicationDisplayName("Orbit Browser")
    app.setOrganizationName("Orbit Browser")
    app.setOrganizationDomain("orbit.browser")
    app.setApplicationVersion(APP_VERSION)
    app.setWindowIcon(app_icon())
    app.setFont(QFont("Segoe UI", 10))
    win = MainWindow(); win.show()
    if "--check-update" in sys.argv:
        QTimer.singleShot(800, lambda: win.check_for_updates(manual=True))
    sys.exit(app.exec())

if __name__ == "__main__":
    main()
