'use strict';
/* Orbit Browser core (no Electron): data, server, sync crypto, engine,
 * proxy, fingerprint flags, usage limits. Node built-ins only.
 * Ported from the Python app (main.py v1.0.3) behaviour.
 * Fresh-install rule: NO legacy migration, NO preinstalled anything —
 * default data is empty (no sample profiles, no demo account, no
 * bundled extensions, no team). The engine is downloaded by the app. */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const net = require('net');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');

const APP_VERSION = require('../../package.json').version;
const SERVER_URL = 'https://orbit-browser.pubstats.workers.dev';
const ENGINE_VERSION = '159.0.8154.34';
const ENGINE_ZIP_SHA256 = '1815bbd0485874b84061fbca0e9c194ec8365c9e262c6e878e9b6c96ee7bcd05';
const ENGINE_DOWNLOAD_URL = SERVER_URL + '/api/engine-download';
const APP_VERSION_URL = SERVER_URL + '/api/app-version';
const APP_DOWNLOAD_URL = SERVER_URL + '/api/app-download';

const USER_DIR = process.env.ORBIT_DATA_DIR
  ? path.resolve(process.env.ORBIT_DATA_DIR)
  : path.join(process.env.APPDATA || os.homedir(), 'Orbit Browser');
const DATA_FILE = path.join(USER_DIR, 'data.json');
const CACHE_DIR = path.join(USER_DIR, 'cache');
const ENGINE_DIR = path.join(USER_DIR, 'engine', 'OrbitBrowser');
const ENGINE_EXE = path.join(ENGINE_DIR, 'OrbitBrowser.exe');
const PROFILES_DIR = path.join(USER_DIR, 'profiles');
const EXTENSIONS_DIR = path.join(USER_DIR, 'extensions');

function ensureDirs() {
  for (const d of [USER_DIR, CACHE_DIR, PROFILES_DIR, EXTENSIONS_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) {}
  }
}
ensureDirs();

function nowStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtBytes(n) {
  n = Number(n) || 0;
  for (const unit of ['B', 'KB', 'MB', 'GB']) {
    if (n < 1024 || unit === 'GB') return unit === 'B' ? `${n.toFixed(0)} B` : `${n.toFixed(2)} ${unit}`;
    n /= 1024;
  }
  return '0 B';
}
function sha256Hex(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }

/* ---------------- data (fresh install = empty) ---------------- */
function defaultData() {
  return {
    theme: 'Violet Orbit',
    user: '',
    current_user: { name: '', email: '' },
    accounts: [],
    engine: { status: 'not_downloaded', progress: 0 },
    groups: ['Default Group'],
    tags: ['Warm', 'New', 'VIP'],
    profiles: [],
    recycle: [],
    proxies: [],
    extensions: [],
    team: [],
    settings: { auto_clear_cache: true, notifications: true, windows_notifications: true, developer_mode: false },
    usage: { date: '', opens: 0, new: 0 },
    limits: { profiles: 5, opens: 20, new: 5 },
    server: { url: SERVER_URL, token: '', email: '' },
    session: {},
  };
}
/* Ek profile ID ek waqt mein sirf ek jagah: ya Browser Profiles ya
 * Recycle Bin, dono mein kabhi nahi. Legacy glitch mein sync delete ki
 * gayi profile ko wapas profiles mein daal deta tha aur Recycle Bin entry
 * bhi reh jati thi. Aisi dono-jagah wali profile asal mein restored hai,
 * is liye profiles wali entry rehti hai aur Recycle Bin duplicate hat
 * jata hai — profile folder/data kabhi delete nahi hota. */
function normalizeProfileLists(d) {
  if (!d || typeof d !== 'object') return d;
  const dedupe = (list) => {
    const seen = new Set(); const out = [];
    for (const p of (Array.isArray(list) ? list : [])) {
      if (!p || !p.id || seen.has(p.id)) continue;
      seen.add(p.id); out.push(p);
    }
    return out;
  };
  d.profiles = dedupe(d.profiles);
  const profileIds = new Set(d.profiles.map((p) => p.id));
  d.recycle = dedupe(d.recycle).filter((p) => !profileIds.has(p.id));
  return d;
}
function loadData() {
  ensureDirs();
  if (fs.existsSync(DATA_FILE)) {
    try {
      const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      const base = Object.assign(defaultData(), d);
      if (!Array.isArray(base.accounts)) base.accounts = [];
      if (!base.engine || typeof base.engine !== 'object') base.engine = { status: 'not_downloaded', progress: 0 };
      if (!base.current_user || typeof base.current_user !== 'object') base.current_user = { name: '', email: base.user || '' };
      if (!base.settings || typeof base.settings !== 'object') base.settings = defaultData().settings;
      if (!base.server || typeof base.server !== 'object') base.server = { url: SERVER_URL, token: '', email: '' };
      if (!base.usage || typeof base.usage !== 'object') base.usage = { date: '', opens: 0, new: 0 };
      if (!base.limits || typeof base.limits !== 'object') base.limits = { profiles: 5, opens: 20, new: 5 };
      if (JSON.stringify(base.limits) === JSON.stringify({ profiles: 100, opens: 100, new: 10 })) {
        base.limits = { profiles: 5, opens: 20, new: 5 };
      }
      if (!base.session || typeof base.session !== 'object') base.session = {};
      for (const k of ['profiles', 'recycle', 'proxies', 'extensions', 'team', 'groups', 'tags']) {
        if (!Array.isArray(base[k])) base[k] = defaultData()[k];
      }
      return normalizeProfileLists(base);
    } catch (_) { /* corrupt data.json: start fresh below */ }
  }
  const d = defaultData();
  saveData(d);
  return d;
}
function saveData(d) {
  normalizeProfileLists(d);
  ensureDirs();
  const tmp = DATA_FILE + '.orbit-new';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}

/* ---------------- usage / plan limits (24h window) ---------------- */
function todayUsage(data) {
  if (!data.usage || typeof data.usage !== 'object') data.usage = { date: '', opens: 0, new: 0 };
  const usage = data.usage;
  const nowTs = Math.floor(Date.now() / 1000);
  let start = parseInt(usage.window_start, 10) || 0;
  if (!start) {
    // Old data without window_start: keep counts, start the window now.
    usage.window_start = nowTs;
    if (!usage.date) usage.date = nowStr().slice(0, 10);
    usage.opens = parseInt(usage.opens, 10) || 0;
    usage.new = parseInt(usage.new, 10) || 0;
    saveData(data);
  } else if (nowTs - start >= 24 * 3600) {
    usage.date = nowStr().slice(0, 10);
    usage.window_start = nowTs;
    usage.opens = 0;
    usage.new = 0;
    saveData(data);
  }
  return usage;
}
function usageResetHoursLeft(data) {
  const usage = todayUsage(data);
  const start = parseInt(usage.window_start, 10) || Math.floor(Date.now() / 1000);
  const left = 24 * 3600 - (Math.floor(Date.now() / 1000) - start);
  return Math.max(0, Math.round((left / 3600) * 10) / 10);
}
function bumpUsage(data, key) {
  const usage = todayUsage(data);
  usage[key] = (parseInt(usage[key], 10) || 0) + 1;
  saveData(data);
  return usage[key];
}
function isServerUser(data) {
  const email = (data.current_user || {}).email || '';
  const srv = data.server || {};
  return Boolean(srv.token) && email === (srv.email || '') && email !== '';
}
function planLimits(data) {
  // Free = 5 profiles / 5 new per 24h / 20 openings per 24h / 1 team.
  // -1 means unlimited (owner).
  const limits = { profiles: 5, opens: 20, new: 5, team: 1 };
  const srvLimits = (data.server || {}).limits || {};
  if (isServerUser(data) && Object.keys(srvLimits).length) {
    const num = (v, dflt) => (v === undefined || v === null || isNaN(parseInt(v, 10)) ? dflt : parseInt(v, 10));
    return {
      profiles: num(srvLimits.profiles, 5),
      opens: num(srvLimits.opens_per_day, 20),
      new: num(srvLimits.new_per_day, 5),
      team: num(srvLimits.team, 1),
    };
  }
  const saved = data.limits || {};
  for (const k of ['profiles', 'opens', 'new']) {
    const v = parseInt(saved[k], 10);
    if (!isNaN(v)) limits[k] = v;
  }
  return limits;
}
function isOwnerAccount(data) {
  const srv = data.server || {};
  return srv.role === 'owner' || srv.plan === 'enterprise' || planLimits(data).opens < 0;
}

/* ---------------- server ---------------- */
function serverRequest(method, apiPath, payload, token, timeoutMs) {
  return new Promise((resolve, reject) => {
    const body = payload === undefined || payload === null ? null : Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = { 'Content-Type': 'application/json', 'User-Agent': 'OrbitBrowser/' + APP_VERSION };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Length'] = body.length;
    const req = https.request(SERVER_URL + apiPath, { method, headers, timeout: timeoutMs || 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) {}
        resolve({ status: res.statusCode, resp: json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/* ---------------- session sync crypto (Python-compatible) ----------------
 * Python derive_sync_key: PBKDF2-HMAC-SHA256, 200000 rounds, dklen 32,
 * salt = SHA256("orbit-browser-sync-v1:" + email.strip().lower()).
 * (Not scrypt — PBKDF2 is what existing server blobs use.)
 * encrypt_session: AES-256-GCM, 12-byte nonce, AAD "orbit-profile:<id>",
 * stored base64(nonce + ciphertext + 16-byte tag). */
const SESSION_DIRS = ['Local Storage', 'Session Storage', 'IndexedDB', 'WebStorage', 'Storage'];
const SESSION_FILES = ['Network/Cookies', 'Network/Cookies-journal', 'Cookies', 'Cookies-journal'];
const SESSION_MAX_BYTES = 12 * 1024 * 1024;
const SENSITIVE_FIELDS = ['cookie', 'password', 'twofa'];

function deriveSyncKey(email, password) {
  const salt = crypto.createHash('sha256')
    .update('orbit-browser-sync-v1:' + String(email).trim().toLowerCase(), 'utf8').digest();
  return crypto.pbkdf2Sync(String(password), salt, 200000, 32, 'sha256');
}
function encryptSession(key, profileId, payload) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from('orbit-profile:' + profileId, 'utf8'));
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64');
}
function decryptSession(key, profileId, enc) {
  const raw = Buffer.from(enc, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from('orbit-profile:' + profileId, 'utf8'));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const pt = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}
function sessionEncPath(profileId) { return path.join(PROFILES_DIR, String(profileId), '_orbit_session.enc.json'); }
function sessionMarkerPath(profileId) { return path.join(PROFILES_DIR, String(profileId), '_orbit_session.json'); }
function readSessionEnc(profileId) {
  try { return JSON.parse(fs.readFileSync(sessionEncPath(profileId), 'utf8')); } catch (_) { return null; }
}
function walkFiles(dir, out) {
  out = out || [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/* ---- plain cookie export/import (DPAPI masla) ----
 * Cookies DB ki values usi PC/user ke DPAPI key se bandhi hoti hain,
 * is liye file doosray PC par login nahi deti. Hal: jis PC par DPAPI
 * khulta hai wahan cookies plain parho, user-password encryption wale
 * session blob mein bhejo; doosray PC par profile khulne par engine
 * khud apne hisaab se dobara encrypt karke laga dega (CDP setCookies).
 * Cookie values kabhi log nahi hoti. */
function normalizePlainCookies(list) {
  const out = [];
  for (const c of list || []) {
    if (!c || !c.name || !c.domain) continue;
    // Kharab value (purana prefix wala export) poora setCookies batch
    // reject karwa deti hai: control/replacement chars wali cookie chhodo.
    if (/[\u0000-\u001f\u007f\ufffd]/.test(String(c.value || ''))) continue;
    const item = {
      name: String(c.name), value: String(c.value || ''),
      domain: String(c.domain), path: String(c.path || '/'),
      secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly),
    };
    const exp = Number(c.expires);
    // Expired cookie setCookies batch ko reject/delete kar sakti hai.
    if (exp > 0 && exp <= Math.floor(Date.now() / 1000)) continue;
    if (exp > 0) item.expires = exp;
    if (c.sameSite && ['Strict', 'Lax', 'None'].includes(c.sameSite) &&
        !(c.sameSite === 'None' && !item.secure)) item.sameSite = c.sameSite;
    out.push(item);
  }
  return out;
}
/* CDP CookieParam banao: __Host- cookie domain ke saath reject hoti hai
 * (url + path=/ + secure lazmi), __Secure- secure lazmi. Aik aisi cookie
 * poora setCookies batch gira deti thi aur login inject hi nahi hota tha. */
function toCdpCookieParams(list) {
  return normalizePlainCookies(list).map((c) => {
    const host = String(c.domain).replace(/^\./, '');
    if (c.name.startsWith('__Host-')) {
      const out = { name: c.name, value: c.value, url: 'https://' + host + '/',
        path: '/', secure: true, httpOnly: c.httpOnly };
      if (c.expires) out.expires = c.expires;
      if (c.sameSite) out.sameSite = c.sameSite;
      return out;
    }
    const out = { ...c };
    if (c.name.startsWith('__Secure-')) out.secure = true;
    return out;
  });
}
function plainHasLoginCookie(list) {
  return (list || []).some((c) => c && c.name === 'c_user' && String(c.value || ''));
}
/* Login wali session ko login-page wali cookies se overwrite mat karo:
 * PC3 par profile khula, login page aaya, band honay par cached datr-type
 * cookies ne server ki asal c_user session mita di thi. Sirf jaan boojh
 * kar logout (logged_out_at naya) is guard ko bypass karta hai. */
function shouldPreserveLoginSession(existingPlain, newPlain, loggedOutAt, existingSavedAt) {
  if (!plainHasLoginCookie(existingPlain)) return false;
  if (plainHasLoginCookie(newPlain)) return false;
  if ((parseInt(loggedOutAt, 10) || 0) > (parseInt(existingSavedAt, 10) || 0)) return false;
  return true;
}
function encryptCookieValueV10(value, key, domain) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  // Chromium 127+ plaintext se pehle SHA256(host_key) 32-byte prefix lagata hai.
  const plain = domain
    ? Buffer.concat([crypto.createHash('sha256').update(String(domain), 'utf8').digest(),
        Buffer.from(String(value), 'utf8')])
    : Buffer.from(String(value), 'utf8');
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from('v10'), nonce, ct, cipher.getAuthTag()]);
}
function decryptCookieValueV10(buf, key, domain) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '', 'base64');
  if (raw.length < 3 + 12 + 16 || raw.subarray(0, 3).toString() !== 'v10') return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(3, 15));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    let pt = Buffer.concat([decipher.update(raw.subarray(15, raw.length - 16)), decipher.final()]);
    // Asal wajah (2.2.16): Chromium plaintext ke shuru mein SHA256(host_key)
    // prefix hota hai. Woh value mein reh jaye to cookie kharab ho jati hai
    // aur doosray PC par login nahi banta, chahe sync 50/50 dikhe.
    if (domain && pt.length > 32) {
      const prefix = crypto.createHash('sha256').update(String(domain), 'utf8').digest();
      if (pt.subarray(0, 32).equals(prefix)) pt = pt.subarray(32);
    }
    return pt.toString('utf8');
  } catch (_) { return null; }
}
/* Windows par Local State ki DPAPI key kholo aur Cookies SQLite parho.
 * PowerShell sirf encrypted rows + khuli hui key deta hai (stdout, log
 * nahi); plain values Node mein banti hain aur seedha encrypted blob
 * mein jati hain. Test ke liye rows/key inject ho sakte hain. */
function exportPlainCookies(profile, opts) {
  const o = opts || {};
  let rows = o.rows || null;
  let key = o.key || null;
  if (!rows) {
    if (process.platform !== 'win32') return [];
    const root = path.join(PROFILES_DIR, String(profile.id));
    const db = [path.join(root, 'Default', 'Network', 'Cookies'),
      path.join(root, 'Default', 'Cookies')].find((f) => fs.existsSync(f));
    const localState = path.join(root, 'Local State');
    if (!db || !fs.existsSync(localState)) return [];
    const script = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$ls = Get-Content -LiteralPath $env:ORBIT_LS -Raw | ConvertFrom-Json
$encKey = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)
if ([Text.Encoding]::ASCII.GetString($encKey[0..4]) -eq 'DPAPI') { $encKey = $encKey[5..($encKey.Length-1)] }
$key = [Security.Cryptography.ProtectedData]::Unprotect($encKey, $null, 'CurrentUser')
Add-Type @"
using System; using System.Runtime.InteropServices;
public class OrbitSqlite {
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_open_v2(string f, out IntPtr db, int flags, IntPtr vfs);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_prepare_v2(IntPtr db, string sql, int n, out IntPtr stmt, IntPtr tail);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_step(IntPtr stmt);
  [DllImport("winsqlite3.dll")] public static extern IntPtr sqlite3_column_text(IntPtr stmt, int i);
  [DllImport("winsqlite3.dll")] public static extern IntPtr sqlite3_column_blob(IntPtr stmt, int i);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_column_bytes(IntPtr stmt, int i);
  [DllImport("winsqlite3.dll")] public static extern double sqlite3_column_double(IntPtr stmt, int i);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_column_int(IntPtr stmt, int i);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_finalize(IntPtr stmt);
  [DllImport("winsqlite3.dll")] public static extern int sqlite3_close(IntPtr db);
}
"@
$tmpDb = Join-Path $env:TEMP ('orbit-cookies-' + [Guid]::NewGuid().ToString('N') + '.db')
Copy-Item -LiteralPath $env:ORBIT_DB -Destination $tmpDb -Force
foreach ($suffix in '-wal','-shm') { if (Test-Path -LiteralPath ($env:ORBIT_DB + $suffix)) { Copy-Item -LiteralPath ($env:ORBIT_DB + $suffix) -Destination ($tmpDb + $suffix) -Force } }
$db = [IntPtr]::Zero
if ([OrbitSqlite]::sqlite3_open_v2($tmpDb, [ref]$db, 2, [IntPtr]::Zero) -ne 0) { throw 'db open failed' }
$sql = "SELECT host_key,name,value,path,expires_utc,is_secure,is_httponly,encrypted_value FROM cookies"
$stmt = [IntPtr]::Zero
if ([OrbitSqlite]::sqlite3_prepare_v2($db, $sql, -1, [ref]$stmt, [IntPtr]::Zero) -ne 0) { throw 'prepare failed' }
$rows = @()
while ([OrbitSqlite]::sqlite3_step($stmt) -eq 100) {
  $len = [OrbitSqlite]::sqlite3_column_bytes($stmt, 7)
  $ptr = [OrbitSqlite]::sqlite3_column_blob($stmt, 7)
  $bytes = New-Object byte[] $len
  if ($len -gt 0) { [Runtime.InteropServices.Marshal]::Copy($ptr, $bytes, 0, $len) }
  $rows += [pscustomobject]@{
    domain = [Runtime.InteropServices.Marshal]::PtrToStringAnsi([OrbitSqlite]::sqlite3_column_text($stmt,0))
    name = [Runtime.InteropServices.Marshal]::PtrToStringAnsi([OrbitSqlite]::sqlite3_column_text($stmt,1))
    value = [Runtime.InteropServices.Marshal]::PtrToStringAnsi([OrbitSqlite]::sqlite3_column_text($stmt,2))
    path = [Runtime.InteropServices.Marshal]::PtrToStringAnsi([OrbitSqlite]::sqlite3_column_text($stmt,3))
    expires_utc = [OrbitSqlite]::sqlite3_column_double($stmt,4)
    secure = [OrbitSqlite]::sqlite3_column_int($stmt,5)
    httpOnly = [OrbitSqlite]::sqlite3_column_int($stmt,6)
    enc = [Convert]::ToBase64String($bytes)
  }
}
[void][OrbitSqlite]::sqlite3_finalize($stmt); [void][OrbitSqlite]::sqlite3_close($db)
Remove-Item -LiteralPath $tmpDb, ($tmpDb + '-wal'), ($tmpDb + '-shm') -Force -ErrorAction SilentlyContinue
[pscustomobject]@{ key = [Convert]::ToBase64String($key); rows = $rows } | ConvertTo-Json -Depth 4 -Compress
`;
    try {
      const out = execFileSync('powershell',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
        { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024,
          env: Object.assign({}, process.env, { ORBIT_DB: db, ORBIT_LS: localState }) });
      const parsed = JSON.parse(out);
      key = Buffer.from(parsed.key, 'base64');
      rows = Array.isArray(parsed.rows) ? parsed.rows : [parsed.rows].filter(Boolean);
    } catch (_) { return []; }
  }
  const plain = [];
  for (const r of rows || []) {
    let value = r.value || '';
    if (!value && r.enc && key) value = decryptCookieValueV10(Buffer.from(r.enc, 'base64'), key, r.domain) || '';
    if (!value && r.enc) continue; // khul nahi saka: khaali cookie mat bhejo
    // Chromium expires_utc: 1601 se microseconds; CDP expires: unix seconds.
    let expires = Number(r.expires) || 0;
    if (!expires && Number(r.expires_utc) > 0) {
      expires = Math.floor(Number(r.expires_utc) / 1000000) - 11644473600;
      if (expires <= 0) expires = 0;
    }
    plain.push({ name: r.name, value, domain: r.domain, path: r.path || '/',
      secure: Boolean(r.secure), httpOnly: Boolean(r.httpOnly), expires });
  }
  return normalizePlainCookies(plain);
}
function plainCookiesFromBlob(profile, key) {
  if (!key) return [];
  const blob = readSessionEnc(profile.id);
  if (!blob || !blob.enc) return [];
  try {
    const payload = decryptSession(key, profile.id, blob.enc);
    return normalizePlainCookies(payload.cookies_plain || []);
  } catch (_) { return []; }
}
function markPlainApplied(profileId, savedAt, key) {
  let marker = {};
  try { marker = JSON.parse(fs.readFileSync(sessionMarkerPath(profileId), 'utf8')); } catch (_) {}
  marker.plain_applied_at = parseInt(savedAt, 10) || Date.now();
  if (key) marker.key_id = syncKeyId(key);
  try {
    fs.mkdirSync(path.dirname(sessionMarkerPath(profileId)), { recursive: true });
    fs.writeFileSync(sessionMarkerPath(profileId), JSON.stringify(marker), 'utf8');
  } catch (_) {}
}
function plainNeedsApply(profile) {
  const blob = readSessionEnc(profile.id);
  if (!blob || !blob.enc || !blob.has_plain || (parseInt(blob.v, 10) || 0) < 3) return false;
  try {
    const marker = JSON.parse(fs.readFileSync(sessionMarkerPath(profile.id), 'utf8'));
    return (parseInt(marker.plain_applied_at, 10) || 0) < (parseInt(blob.saved_at, 10) || 0);
  } catch (_) { return true; }
}

function collectSessionPayload(profile, plainCookies) {
  // Cookies + web storage files + sensitive fields, for encryption.
  // Cache folders are never included. (Plain-cookie export needs DPAPI +
  // SQLite, unavailable with Node built-ins only; the Cookies DB file and
  // Local State still sync, same fallback as the Python app.)
  const root = path.join(PROFILES_DIR, String(profile.id), 'Default');
  const files = {};
  let total = 0;
  let candidates = SESSION_FILES.map((rel) => path.join(root, rel));
  for (const d of SESSION_DIRS) candidates = candidates.concat(walkFiles(path.join(root, d)));
  for (const f of candidates) {
    if (path.basename(f) === 'LOCK') continue; // leveldb LOCK would block restore
    let data;
    try { if (!fs.statSync(f).isFile()) continue; data = fs.readFileSync(f); } catch (_) { continue; }
    total += data.length;
    if (total > SESSION_MAX_BYTES) break;
    files[path.relative(root, f).split(path.sep).join('/')] = data.toString('base64');
  }
  const localState = path.join(PROFILES_DIR, String(profile.id), 'Local State');
  try { files['../Local State'] = fs.readFileSync(localState).toString('base64'); } catch (_) {}
  const fields = {};
  for (const k of SENSITIVE_FIELDS) fields[k] = profile[k] || '';
  const pd = profile.proxy_detail || {};
  if (pd.password) fields.proxy_password = pd.password;
  return { files, fields, cookies_plain: normalizePlainCookies(plainCookies || []) };
}
function syncKeyId(key) {
  if (!key) return '';
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}
function writeSessionMarker(profileId, savedAt, key) {
  try {
    fs.mkdirSync(path.dirname(sessionMarkerPath(profileId)), { recursive: true });
    fs.writeFileSync(sessionMarkerPath(profileId),
      JSON.stringify({ saved_at: parseInt(savedAt, 10) || 0, key_id: syncKeyId(key) }), 'utf8');
  } catch (_) {}
}
function harvestProfileSession(profile, key, plainCookies) {
  if (!key) return null;
  let plain = plainCookies;
  if (plain === undefined) {
    try { plain = exportPlainCookies(profile); } catch (_) { plain = []; }
  }
  // Khaali plain se purani login wali session overwrite mat karo (PC3 par
  // profile khul-band honay se server session kharab ho jati thi).
  const existing = readSessionEnc(profile.id);
  if (existing && existing.has_plain && !(plain && plain.length)) {
    return parseInt(existing.saved_at, 10) || null;
  }
  if (existing && existing.has_plain && (parseInt(existing.v, 10) || 0) >= 3) {
    const existingPlain = plainCookiesFromBlob(profile, key);
    if (shouldPreserveLoginSession(existingPlain, plain,
        profile.logged_out_at, existing.saved_at)) {
      return parseInt(existing.saved_at, 10) || null;
    }
  }
  const payload = collectSessionPayload(profile, plain);
  if (!Object.keys(payload.files).length && !Object.values(payload.fields).some(Boolean)) return null;
  const savedAt = Date.now();
  const enc = encryptSession(key, profile.id, payload);
  fs.mkdirSync(path.dirname(sessionEncPath(profile.id)), { recursive: true });
  fs.writeFileSync(sessionEncPath(profile.id), JSON.stringify({ v: 3, saved_at: savedAt, has_plain: payload.cookies_plain.length > 0, enc }), 'utf8');
  writeSessionMarker(profile.id, savedAt, key);
  profile.session_saved_at = savedAt;
  return savedAt;
}
function hasLocalSessionFiles(profile) {
  const root = path.join(PROFILES_DIR, String(profile.id), 'Default');
  const candidates = SESSION_FILES.map((rel) => path.join(root, rel));
  for (const d of SESSION_DIRS) candidates.push(...walkFiles(path.join(root, d)));
  for (const f of candidates) {
    if (path.basename(f) === 'LOCK') continue;
    try { if (fs.statSync(f).isFile() && fs.statSync(f).size > 0) return true; } catch (_) {}
  }
  return false;
}
/* Password admin side se badal jaye to server blob purani key se encrypted
 * rehta hai aur nayi key se decrypt nahi hota. Agar isi PC par profile ka
 * local session folder/Cookies maujood hai to local session ko nayi key se
 * re-encrypt kar do (harvest), taake syncUp ke baad dusri device par bhi
 * cookies khul jayen. Local folder kabhi wipe/overwrite nahi hota: decrypt
 * fail par sirf enc blob badalta hai, wo bhi sirf jab local session hai.
 * Return: {status:'ok'|'recovered'|'unrecoverable'|'none', saved_at?} */
function recoverProfileSession(profile, key) {
  if (!key || !profile || !profile.id) return { status: 'none' };
  const blob = readSessionEnc(profile.id);
  if (!blob || !blob.enc) return { status: 'none' };
  let marker = null;
  try { marker = JSON.parse(fs.readFileSync(sessionMarkerPath(profile.id), 'utf8')); } catch (_) {}
  if (marker && marker.key_id && marker.key_id === syncKeyId(key) &&
      (parseInt(marker.saved_at, 10) || 0) >= (parseInt(blob.saved_at, 10) || 0)) {
    return { status: 'ok' };
  }
  try {
    decryptSession(key, profile.id, blob.enc);
    writeSessionMarker(profile.id, blob.saved_at, key);
    return { status: 'ok' };
  } catch (_) { /* purani key ka blob: neeche local session se recovery */ }
  if (!hasLocalSessionFiles(profile)) return { status: 'unrecoverable' };
  const savedAt = harvestProfileSession(profile, key);
  if (!savedAt) return { status: 'unrecoverable' };
  return { status: 'recovered', saved_at: savedAt };
}
function localSessionMtime(profile) {
  const root = path.join(PROFILES_DIR, String(profile.id), 'Default');
  let candidates = SESSION_FILES.map((rel) => path.join(root, rel));
  for (const d of SESSION_DIRS) candidates = candidates.concat(walkFiles(path.join(root, d)));
  let latest = 0;
  for (const f of candidates) {
    if (path.basename(f) === 'LOCK') continue;
    try {
      const st = fs.statSync(f);
      if (st.isFile() && st.size > 0) latest = Math.max(latest, st.mtimeMs);
    } catch (_) {}
  }
  return latest;
}
function readSessionMarker(profileId) {
  try { return JSON.parse(fs.readFileSync(sessionMarkerPath(profileId), 'utf8')); } catch (_) { return null; }
}
/* Missing-session upload plan: jis profile ki local Cookies/session is PC
 * par hai lekin server par current blob nahi (kabhi harvest hi nahi hua,
 * ya local session server blob se naya hai), sirf wohi upload hogi.
 * serverSavedAtById: id -> server blob saved_at (0 = server par nahi).
 * Running profile skip (Cookies locked), jaan boojh kar logout ki gayi
 * profile skip, local session na ho to skip (dusri device ki khaali
 * profile server session ko overwrite na kare). Marker/blob saved_at
 * server ke barabar ya aage ho to dobara upload nahi hota.
 * Return: [{profile, action:'harvest'|'upload'}] */
function planMissingSessionUploads(profiles, serverSavedAtById, runningIds, key, exportFn) {
  const doExport = exportFn || exportPlainCookies;
  const plan = [];
  if (!key) return plan;
  const running = runningIds instanceof Set ? runningIds : new Set(runningIds || []);
  const server = serverSavedAtById || {};
  for (const profile of profiles || []) {
    if (!profile || !profile.id || running.has(profile.id)) continue;
    const localMtime = localSessionMtime(profile);
    if (!localMtime) continue;
    const loggedOutAt = parseInt(profile.logged_out_at, 10) || 0;
    if (loggedOutAt > 0 && loggedOutAt >= localMtime) continue;
    const serverMeta = server[profile.id];
    const serverSavedAt = parseInt(serverMeta && typeof serverMeta === 'object' ? serverMeta.saved_at : serverMeta, 10) || 0;
    // v<3 plain kharab hai (domain-hash prefix value mein tha): synced nahi.
    const serverHasPlain = Boolean(serverMeta && typeof serverMeta === 'object' &&
      serverMeta.has_plain && (parseInt(serverMeta.v, 10) || 0) >= 3);
    const blob = readSessionEnc(profile.id);
    const blobHasPlain = Boolean(blob && blob.has_plain && (parseInt(blob.v, 10) || 0) >= 3);
    const blobSavedAt = blob && blob.enc ? (parseInt(blob.saved_at, 10) || 0) : 0;
    const tryUpgradeHarvest = () => {
      let plain = [];
      try { plain = doExport(profile); } catch (_) {}
      plain = normalizePlainCookies(plain);
      if (!plain.length) return false;
      // Doosray PC ki khaali/kam cookies asal session ko overwrite na karein:
      // local export blob wali plain tadaad ke qareeb ho tab hi upgrade.
      const blobPlainCount = plainCookiesFromBlob(profile, key).length;
      // Login cookie maujood hai to count kam honay par bhi upgrade karo,
      // warna aik profile puranay format par hamesha phansi rehti hai.
      if (blobPlainCount > 0 && plain.length < Math.ceil(blobPlainCount * 0.8) &&
          !(plainHasLoginCookie(plain) && plain.length >= 3)) return false;
      plan.push({ profile, action: 'harvest', plainCookies: plain });
      return true;
    };
    if (serverHasPlain && !blobHasPlain) {
      const marker = readSessionMarker(profile.id);
      if (!marker || (parseInt(marker.plain_applied_at, 10) || 0) < serverSavedAt) continue;
    }
    // Recovery: blob plain hai lekin login cookie gayab (purani login-page
    // harvest ne mita di thi) aur is PC ki asal Cookies mein c_user hai:
    // timestamp jo bhi ho, yahan se dobara harvest karke session bachao.
    // Export sirf login-less blob par chalta hai, har sync par nahi.
    if (blobHasPlain && !plainHasLoginCookie(plainCookiesFromBlob(profile, key))) {
      let localPlain = [];
      try { localPlain = normalizePlainCookies(doExport(profile)); } catch (_) {}
      if (plainHasLoginCookie(localPlain)) {
        plan.push({ profile, action: 'harvest', plainCookies: localPlain });
        continue;
      }
    }
    // Local blob plain v3 hai lekin server purana format: timestamp
    // server ka naya ho tab bhi upload karo, warna sync 49/50 par phans
    // jata hai. Login cookie na ho aur server naya ho to protect karo.
    if (blobHasPlain && !serverHasPlain) {
      const localPlain = plainCookiesFromBlob(profile, key);
      if (plainHasLoginCookie(localPlain) || serverSavedAt <= blobSavedAt) {
        plan.push({ profile, action: 'upload' });
        continue;
      }
    }
    // Server ke paas local se naya ya barabar session hai: kuch nahi karna.
    // (Restore par file mtime blob wali rakhi jati hai, is liye wohi
    // session dobara upload nahi hoti.)
    if (serverSavedAt > 0 && serverSavedAt >= blobSavedAt && serverSavedAt >= localMtime) {
      // Purana file-only blob (plain cookies nahi): DPAPI ki wajah se
      // doosray PC par login nahi aata, is liye aik dafa upgrade harvest.
      // Sirf tab jab is PC par plain export mumkin ho, warna loop na bane.
      if (!serverHasPlain && !blobHasPlain) tryUpgradeHarvest();
      continue;
    }
    if (blobSavedAt > serverSavedAt && blobSavedAt >= localMtime) {
      if (!blobHasPlain) {
        if (tryUpgradeHarvest()) continue;
        if (blob && blob.has_plain) continue; // kharab v2 upload mat karo
      }
      plan.push({ profile, action: 'upload' }); // blob tayyar hai, sirf bhejna hai
    } else if (serverHasPlain && !blobHasPlain) {
      const marker = readSessionMarker(profile.id);
      if (!marker || (parseInt(marker.plain_applied_at, 10) || 0) < serverSavedAt) continue;
      plan.push({ profile, action: 'harvest' });
    } else {
      plan.push({ profile, action: 'harvest' }); // local Cookies se naya blob banao
    }
  }
  return plan;
}
function restoreProfileSession(profile, key) {
  if (!key) return false;
  const blob = readSessionEnc(profile.id);
  if (!blob || !blob.enc) return false;
  let payload;
  try { payload = decryptSession(key, profile.id, blob.enc); } catch (_) { return false; }
  const root = path.join(PROFILES_DIR, String(profile.id), 'Default');
  const hasPlain = (parseInt(blob.v, 10) || 0) >= 3 && Array.isArray(payload.cookies_plain) && payload.cookies_plain.length > 0;
  for (const [rel, b64] of Object.entries(payload.files || {})) {
    // Plain cookies hain to DPAPI-bandhi Cookies/Local State file is PC
    // par mat lagao, warna engine apni key kho dega aur login nahi aayega.
    if (hasPlain && (rel === '../Local State' || /(^|\/)Cookies(-journal)?$/.test(rel))) continue;
    if (rel === '../Local State') {
      const target = path.join(PROFILES_DIR, String(profile.id), 'Local State');
      try { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, Buffer.from(b64, 'base64')); } catch (_) {}
      continue;
    }
    const parts = rel.replace(/\\/g, '/').split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..') || parts[parts.length - 1] === 'LOCK') continue;
    const target = path.join(root, ...parts);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(b64, 'base64'));
      // Restore ki mtime blob wali rakho, warna missing-session plan isay
      // local-naya samajh kar wohi session dobara upload kar dega.
      const when = new Date(parseInt(blob.saved_at, 10) || Date.now());
      fs.utimesSync(target, when, when);
    } catch (_) {}
  }
  const fields = payload.fields || {};
  for (const k of SENSITIVE_FIELDS) if (fields[k]) profile[k] = fields[k];
  if (fields.proxy_password && profile.proxy_detail && typeof profile.proxy_detail === 'object') {
    profile.proxy_detail.password = fields.proxy_password;
  }
  writeSessionMarker(profile.id, blob.saved_at, key);
  return hasPlain ? { plainCookies: normalizePlainCookies(payload.cookies_plain), saved_at: blob.saved_at } : true;
}
function sessionNeedsRestore(profile) {
  const blob = readSessionEnc(profile.id);
  if (!blob) return false;
  const cookies = path.join(PROFILES_DIR, String(profile.id), 'Default', 'Network', 'Cookies');
  if (!fs.existsSync(cookies)) return true;
  try {
    const marker = JSON.parse(fs.readFileSync(sessionMarkerPath(profile.id), 'utf8'));
    return (parseInt(blob.saved_at, 10) || 0) > (parseInt(marker.saved_at, 10) || 0);
  } catch (_) { return true; }
}

/* Sync status (Settings card): server par kitni profiles ki session hai,
 * kitni upload baqi hain. pendingIds queue wali profiles hain; woh synced
 * mein nahi ginti chahe purana blob server par ho. */
function computeSyncStatus(profiles, serverSavedAtById, pendingIds, lastSync, uploading) {
  const list = (profiles || []).filter((x) => x && x.id);
  const server = serverSavedAtById || {};
  const pending = new Set(pendingIds || []);
  let synced = 0;
  for (const x of list) {
    const meta = server[x.id];
    const savedAt = parseInt(meta && typeof meta === 'object' ? meta.saved_at : meta, 10) || 0;
    if (!pending.has(x.id) && savedAt > 0 && meta && typeof meta === 'object' && meta.has_plain && (parseInt(meta.v, 10) || 0) >= 3) synced += 1;
  }
  const total = list.length;
  const pendingCount = list.filter((x) => pending.has(x.id)).length;
  return {
    total, synced, pending: pendingCount,
    missing: Math.max(0, total - synced - pendingCount),
    percent: total ? Math.round((synced / total) * 100) : 100,
    uploading: Boolean(uploading) && pendingCount > 0,
    lastSync: lastSync || '',
    state: pendingCount > 0 ? 'syncing' : (synced >= total ? 'synced' : 'partial'),
  };
}

function publicProfileData(profile) {
  const data = JSON.parse(JSON.stringify(profile));
  for (const k of SENSITIVE_FIELDS) delete data[k];
  if (data.proxy_detail && typeof data.proxy_detail === 'object') delete data.proxy_detail.password;
  data.status = 'Ready';
  return data;
}

/* ---------------- cache clearing (cookies/storage untouched) ---------------- */
const CACHE_NAMES = ['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache',
  'DawnWebGPUCache', 'ShaderCache', 'GrShaderCache', 'GraphiteDawnCache', 'GPUPersistentCache',
  'component_crx_cache', 'extensions_crx_cache', 'BrowserMetrics', 'CertificateRevocation',
  'Subresource Filter', 'Crashpad'];
function dirSize(dir) {
  let total = 0;
  for (const f of walkFiles(dir)) { try { total += fs.statSync(f).size; } catch (_) {} }
  return total;
}
function clearProfileCache(profileId) {
  const root = path.join(PROFILES_DIR, String(profileId));
  let freed = 0;
  const targets = [];
  for (const name of CACHE_NAMES) { targets.push(path.join(root, name)); targets.push(path.join(root, 'Default', name)); }
  targets.push(path.join(root, 'Default', 'Service Worker', 'CacheStorage'));
  targets.push(path.join(root, 'Default', 'Service Worker', 'ScriptCache'));
  for (const t of targets) {
    if (fs.existsSync(t)) { freed += dirSize(t); try { fs.rmSync(t, { recursive: true, force: true }); } catch (_) {} }
  }
  // Temporary proxy-auth extension holds credentials; never keep it.
  try { fs.rmSync(path.join(root, '_orbit_proxy_auth'), { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(path.join(USER_DIR, 'proxy-auth', 'profile-' + String(profileId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)), { recursive: true, force: true }); } catch (_) {}
  return freed;
}
function clearCache(profileId) {
  const target = profileId ? path.join(CACHE_DIR, String(profileId)) : CACHE_DIR;
  let freed = 0;
  if (fs.existsSync(target)) { freed = dirSize(target); try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {} }
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (_) {}
  return freed;
}

/* ---------------- engine download (separate, hash-verified) ---------------- */
function engineInstalled() {
  try { return fs.statSync(ENGINE_EXE).size > 1000000; } catch (_) { return false; }
}
function downloadRange(url, dest, start, end, onBytes, redirectsLeft) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'OrbitBrowser/' + APP_VERSION, Range: `bytes=${start}-${end}` }, timeout: 120000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if ((redirectsLeft === undefined ? 5 : redirectsLeft) <= 0) return reject(new Error('too many redirects'));
        return resolve(downloadRange(new URL(res.headers.location, url).toString(), dest, start, end, onBytes, (redirectsLeft === undefined ? 5 : redirectsLeft) - 1));
      }
      if (res.statusCode !== 206) { res.resume(); return reject(new Error('range download failed (HTTP ' + res.statusCode + ')')); }
      const out = fs.createWriteStream(dest, { flags: 'r+', start });
      res.on('data', (chunk) => { if (onBytes) onBytes(chunk.length); });
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('download timed out')));
    req.on('error', reject);
  });
}
async function downloadFileParallel(url, dest, onProgress) {
  // GitHub single-connection download kuch connections par bohot slow hota hai
  // (36 KB/s measured), jis se button "Installing…" par atka lagta tha.
  // Range chunks parallel download karne se wahi file kai guna tez aati hai.
  const probe = await new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'OrbitBrowser/' + APP_VERSION, Range: 'bytes=0-0' }, timeout: 60000 }, (res) => {
      res.resume();
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        return resolve(downloadFileParallel(new URL(res.headers.location, url).toString(), dest, onProgress));
      }
      const m = String(res.headers['content-range'] || '').match(/\/(\d+)$/);
      resolve({ status: res.statusCode, total: m ? parseInt(m[1], 10) : 0, url });
    });
    req.on('timeout', () => req.destroy(new Error('download timed out')));
    req.on('error', reject);
  });
  if (probe && probe.sha256) return probe;
  const total = probe.total;
  if (probe.status !== 206 || !total || total < 10 * 1024 * 1024) return null;
  const fd = fs.openSync(dest, 'w'); fs.ftruncateSync(fd, total); fs.closeSync(fd);
  const parts = 8;
  const chunk = Math.ceil(total / parts);
  let done = 0;
  const jobs = [];
  for (let i = 0; i < parts; i++) {
    const start = i * chunk;
    const end = Math.min(total - 1, start + chunk - 1);
    if (start > end) break;
    jobs.push(downloadRange(probe.url, dest, start, end, (n) => {
      done += n;
      if (onProgress) onProgress(Math.min(99, Math.floor((done * 100) / total)), done, total);
    }));
  }
  await Promise.all(jobs);
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(dest);
    rs.on('data', (c) => hash.update(c));
    rs.on('end', resolve);
    rs.on('error', reject);
  });
  return { sha256: hash.digest('hex'), bytes: total };
}
async function downloadFile(url, dest, onProgress, redirectsLeft) {
  try {
    const parallel = await downloadFileParallel(url, dest, onProgress);
    if (parallel) return parallel;
  } catch (_) { /* range support na ho to single download par gir jao */ }
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'OrbitBrowser/' + APP_VERSION }, timeout: 120000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if ((redirectsLeft === undefined ? 5 : redirectsLeft) <= 0) return reject(new Error('too many redirects'));
        return resolve(downloadFile(new URL(res.headers.location, url).toString(), dest, onProgress, (redirectsLeft === undefined ? 5 : redirectsLeft) - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('download failed (HTTP ' + res.statusCode + ')')); }
      const total = parseInt(res.headers['content-length'], 10) || 0;
      const hash = crypto.createHash('sha256');
      let done = 0;
      const out = fs.createWriteStream(dest);
      res.on('data', (chunk) => {
        hash.update(chunk); done += chunk.length;
        if (onProgress) onProgress(total ? Math.min(99, Math.floor((done * 100) / total)) : 0, done, total);
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve({ sha256: hash.digest('hex'), bytes: done })));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('download timed out')));
    req.on('error', reject);
  });
}
function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let err = '';
    if (child.stderr) child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || (cmd + ' exited with code ' + code)))));
  });
}
async function downloadEngine(onProgress) {
  const progress = (pct, status) => { if (onProgress) onProgress({ status: status || 'downloading', progress: pct }); };
  progress(0);
  const tmp = path.join(USER_DIR, 'engine-download.zip');
  const { sha256 } = await downloadFile(ENGINE_DOWNLOAD_URL, tmp, (pct) => progress(pct));
  if (sha256.toLowerCase() !== ENGINE_ZIP_SHA256) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw new Error('Download verification failed. Please try again.');
  }
  progress(99, 'installing');
  if (process.platform !== 'win32') {
    throw new Error('Engine install is only supported on Windows (PowerShell Expand-Archive).');
  }
  const extract = path.join(USER_DIR, 'engine-extract');
  fs.rmSync(extract, { recursive: true, force: true });
  fs.mkdirSync(extract, { recursive: true });
  const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    `Expand-Archive -LiteralPath ${psQuote(tmp)} -DestinationPath ${psQuote(extract)} -Force`]);
  let exeRoot = null;
  const search = (dir) => {
    if (exeRoot) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    if (entries.some((e) => e.isFile() && (e.name === 'OrbitBrowser.exe' || e.name === 'chrome.exe'))) { exeRoot = dir; return; }
    for (const e of entries) if (e.isDirectory()) search(path.join(dir, e.name));
  };
  search(extract);
  if (!exeRoot) throw new Error('Engine files were not found in the download.');
  fs.rmSync(ENGINE_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(ENGINE_DIR), { recursive: true });
  fs.renameSync(exeRoot, ENGINE_DIR);
  const chrome = path.join(ENGINE_DIR, 'chrome.exe');
  if (fs.existsSync(chrome) && !fs.existsSync(ENGINE_EXE)) fs.renameSync(chrome, ENGINE_EXE);
  fs.rmSync(extract, { recursive: true, force: true });
  try { fs.unlinkSync(tmp); } catch (_) {}
  if (!engineInstalled()) throw new Error('Engine install did not complete.');
  progress(100, 'installed');
  return { status: 'installed', progress: 100, version: ENGINE_VERSION };
}

/* ---------------- fingerprint seed / alias values ---------------- */
const ALIAS_ANCHORS = {
  nvidia: 'windows-d3d11-nvidia-0947761dfbe9',
  intel: 'windows-d3d11-intel-79dfeb5b4f99',
  qualcomm: 'windows-d3d11-qualcomm-6388f9914f3f',
};
const ALIAS_RESOLUTIONS = [[[1920, 1080], 40], [[1366, 768], 15], [[1536, 864], 12],
  [[1440, 900], 8], [[1600, 900], 8], [[2560, 1440], 10], [[1280, 720], 7]];
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(text) {
  let crc = 0xffffffff;
  for (const b of Buffer.from(String(text), 'utf8')) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function bucket(seed, salt) {
  // BigInt: Python ints are exact; JS floats would drift at this size.
  return Number((((BigInt((Number(seed || 0) ^ salt) >>> 0) * 2654435761n) >> 16n) % 100n));
}
function profileSeed(profile) {
  if (profile.seed) return parseInt(profile.seed, 10);
  return crc32(`${profile.id || ''}:${profile.name || ''}`) & 0x7fffffff;
}
function aliasResolution(seed) {
  const x = bucket(seed, 0x9e3779b9);
  let acc = 0;
  for (const [res, w] of ALIAS_RESOLUTIONS) { acc += w; if (x < acc) return res; }
  return [1920, 1080];
}
function aliasCores(preset, seed) {
  const cores = Math.min(parseInt(preset, 10) || 8, 8);
  if (cores !== 8) return cores;
  const x = bucket(seed, 0x85ebca6b);
  return x < 60 ? 8 : (x < 85 ? 6 : 4);
}
// Host se zyada cores/memory fingerprint flag engine ko foran band kar deta
// hai (PC 3: 4 cores/8 GB par hardware-concurrency=8 aur device-memory=8
// dono par engine exit confirm). Is liye dono hamesha host ke andar cap karo.
function capCores(requested, hostCores) {
  const host = Math.max(1, parseInt(hostCores, 10) || 1);
  const want = Math.max(1, parseInt(requested, 10) || 1);
  return Math.min(want, host);
}
function capDeviceMemory(requested, hostGB) {
  const want = requested >= 8 ? 8 : (requested >= 4 ? 4 : 2);
  const host = Number(hostGB) || 0;
  // Host RAM ke barabar value bhi crash karti hai (8 GB host par 8), is liye
  // host se sakhti se chhoti sab se bari allowed value; 16 GB+ par 8 theek.
  const cap = host > 8 ? 8 : (host > 4 ? 4 : 2);
  return Math.min(want, cap);
}
// Running state ka single source of truth main process ka running Map hai.
// Server sync status hamesha 'Ready' bhejta hai (publicProfileData) aur
// renderer 'open'/'closed' save karta hai — dono asal running state ko
// overwrite karke Close button gayab kar dete thay. Is liye har jagah
// status running IDs se dobara lagao, kahin se aaya hua status kabhi
// bharosa mat karo.
function applyRunningStatus(profiles, runningIds, runningLabel, idleLabel) {
  const running = new Set(runningIds || []);
  const on = runningLabel || 'Running';
  const off = idleLabel || 'Ready';
  for (const p of profiles || []) {
    if (p && p.id) p.status = running.has(p.id) ? on : off;
  }
  return profiles;
}
// Open profile ki window front lane ke liye Win32 script: engine ke main
// process (child pid) ki visible top-level window dhoondo, restore karke
// foreground karo. CDP pipe developer-mode ke liye bandha hai, us par
// Page.bringToFront ke liye target/session sambhalna padta; Win32 seedha
// asal window ko front lata hai jo user ko chahiye.
function buildFocusWindowScript(pid) {
  const id = parseInt(pid, 10);
  if (!id || id <= 0) return null;
  return [
    "$sig = @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class OrbitWin {',
    '  public delegate bool EnumProc(IntPtr h, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);',
    '}',
    "'@",
    'Add-Type -TypeDefinition $sig',
    `$targetPid = ${id}`,
    '$found = [IntPtr]::Zero',
    '[OrbitWin]::EnumWindows({ param($h, $l)',
    '  $wpid = 0',
    '  [void][OrbitWin]::GetWindowThreadProcessId($h, [ref]$wpid)',
    '  if ($wpid -eq $targetPid -and [OrbitWin]::IsWindowVisible($h)) {',
    '    $script:found = $h',
    '    return $false',
    '  }',
    '  return $true',
    '}, [IntPtr]::Zero) | Out-Null',
    'if ($found -ne [IntPtr]::Zero) {',
    '  if ([OrbitWin]::IsIconic($found)) { [void][OrbitWin]::ShowWindow($found, 9) }',
    '  [void][OrbitWin]::BringWindowToTop($found)',
    '  [void][OrbitWin]::SetForegroundWindow($found)',
    '}',
  ].join('\n');
}
function aliasAnchor(vendorText, seed) {
  const v = String(vendorText || '').toLowerCase();
  if (/nvidia|geforce|rtx|gtx/.test(v)) return ALIAS_ANCHORS.nvidia;
  if (/intel|uhd|iris/.test(v)) return ALIAS_ANCHORS.intel;
  if (/qualcomm|adreno/.test(v)) return ALIAS_ANCHORS.qualcomm;
  return bucket(seed, 0x27d4eb2f) < 70 ? ALIAS_ANCHORS.nvidia : ALIAS_ANCHORS.intel;
}

/* ---------------- geo / proxy helpers ---------------- */
const COUNTRY_GEO = {
  jp: ['Asia/Tokyo', 'ja-JP'], pk: ['Asia/Karachi', 'en-PK'], us: ['America/New_York', 'en-US'],
  gb: ['Europe/London', 'en-GB'], ph: ['Asia/Manila', 'en-PH'], in: ['Asia/Kolkata', 'en-IN'],
  ae: ['Asia/Dubai', 'en-AE'], sa: ['Asia/Riyadh', 'ar-SA'], de: ['Europe/Berlin', 'de-DE'],
  fr: ['Europe/Paris', 'fr-FR'], ca: ['America/Toronto', 'en-CA'], au: ['Australia/Sydney', 'en-AU'],
  sg: ['Asia/Singapore', 'en-SG'], my: ['Asia/Kuala_Lumpur', 'en-MY'], id: ['Asia/Jakarta', 'id-ID'],
  th: ['Asia/Bangkok', 'th-TH'], vn: ['Asia/Ho_Chi_Minh', 'vi-VN'], kr: ['Asia/Seoul', 'ko-KR'],
  cn: ['Asia/Shanghai', 'zh-CN'], br: ['America/Sao_Paulo', 'pt-BR'], eg: ['Africa/Cairo', 'ar-EG'],
  tr: ['Europe/Istanbul', 'tr-TR'], nl: ['Europe/Amsterdam', 'nl-NL'], es: ['Europe/Madrid', 'es-ES'],
  it: ['Europe/Rome', 'it-IT'],
};
function resolveGeo(fp, proxy) {
  let tz = String(fp.timezone || '').trim();
  let loc = String(fp.language || '').trim();
  let code = '';
  if (proxy && typeof proxy === 'object') {
    const user = String(proxy.username || '').toLowerCase();
    for (const marker of ['__cr.', '-country-', 'cr.']) {
      if (user.includes(marker)) { code = user.split(marker)[1].slice(0, 2); break; }
    }
  }
  const [geoTz, geoLoc] = COUNTRY_GEO[code] || ['America/New_York', 'en-US'];
  if (tz === '' || tz === 'Based on IP') tz = geoTz;
  if (loc === '' || loc === 'Based on IP') loc = geoLoc;
  return [tz, loc];
}
function httpGetJson(url, timeoutMs) {
  return new Promise((resolve) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'OrbitBrowser/1.0' }, timeout: timeoutMs || 8000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { resolve(null); } });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}
let directGeoCache = null;
async function directGeo() {
  if (directGeoCache) return directGeoCache;
  const data = await httpGetJson('http://ip-api.com/json/?fields=status,country,countryCode,city,lat,lon,query,timezone', 8000);
  if (data && data.status === 'success' && data.query) {
    directGeoCache = { ip: data.query || '', lat: data.lat, lon: data.lon, city: data.city || '',
      country: data.country || '', country_code: data.countryCode || '', timezone: data.timezone || '' };
    return directGeoCache;
  }
  return null;
}
function stickyProxyDetail(proxy, profileId, nonce) {
  const detail = Object.assign({}, proxy || {});
  const host = String(detail.host || '').toLowerCase();
  const uname = String(detail.username || '').trim();
  if (!uname) return detail;
  const sess = (String(profileId || 'orbit').replace(/[^a-zA-Z0-9]/g, '').slice(0, 18) || 'orbit') + (nonce || '');
  const lower = uname.toLowerCase();
  if (host.includes('dataimpulse') && !lower.includes('sessid')) detail.username = `${uname};sessid.orbit${sess}`;
  else if (host.includes('iproyal') && !lower.includes('_session-')) detail.username = `${uname}_session-orbit${sess}_lifetime-30m`;
  else if ((host.includes('smartproxy') || host.includes('decodo')) && !lower.includes('session-')) detail.username = `${uname}-session-orbit${sess}`;
  else if ((host.includes('superproxy') || host.includes('brightdata')) && !lower.includes('-session-')) detail.username = `${uname}-session-orbit${sess}`;
  return detail;
}
async function prepareProxyGeo(proxy, profileId) {
  const detail = stickyProxyDetail(proxy, profileId);
  let geo = null;
  try { geo = await checkProxyConnection(detail); } catch (_) { geo = null; }
  if (geo && geo.ok && (geo.proxy || geo.hosting)) {
    for (const nonce of ['r1', 'r2']) {
      const cand = stickyProxyDetail(proxy, profileId, nonce);
      let got = null;
      try { got = await checkProxyConnection(cand); } catch (_) { got = null; }
      if (got && got.ok && !got.proxy && !got.hosting) return [cand, got];
    }
  }
  return [detail, geo && geo.ok ? geo : null];
}
function applyProfilePrefs(profileDir, proxyUsed, locale, developerMode) {
  try {
    const defaultDir = path.join(profileDir, 'Default');
    fs.mkdirSync(defaultDir, { recursive: true });
    const prefsPath = path.join(defaultDir, 'Preferences');
    let prefs = {};
    try { prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8')); } catch (_) { prefs = {}; }
    const loc = locale || 'en-US';
    const accept = loc !== 'en-US' ? `${loc},${loc.split('-')[0]},en-US,en` : 'en-US,en';
    prefs.intl = prefs.intl || {};
    prefs.intl.accept_languages = accept;
    prefs.intl.selected_languages = accept;
    prefs.profile = prefs.profile || {};
    prefs.profile.default_content_setting_values = prefs.profile.default_content_setting_values || {};
    prefs.profile.default_content_setting_values.notifications = 2;
    if (developerMode !== undefined) {
      // chrome://extensions Developer mode toggle, all profiles alike.
      prefs.extensions = prefs.extensions || {};
      prefs.extensions.ui = prefs.extensions.ui || {};
      prefs.extensions.ui.developer_mode = developerMode === true;
    }
    if (proxyUsed) {
      prefs.dns_prefetching = prefs.dns_prefetching || {};
      prefs.dns_prefetching.enabled = false;
      prefs.net = prefs.net || {};
      prefs.net.network_prediction_options = 2;
    }
    const tmp = prefsPath + '.orbit-new';
    fs.writeFileSync(tmp, JSON.stringify(prefs), 'utf8');
    fs.renameSync(tmp, prefsPath);
  } catch (_) {}
}

/* ---------------- proxy check + local forwarder ---------------- */
function socks5Connect(detail, targetHost, targetPort) {
  // Returns a socket tunnelled to target via the SOCKS5 proxy.
  return new Promise((resolve, reject) => {
    const username = String(detail.username || '');
    const password = String(detail.password || '');
    const sock = net.createConnection({ host: detail.host, port: parseInt(detail.port, 10) });
    sock.setTimeout(25000);
    let stage = 0;
    let buf = Buffer.alloc(0);
    const fail = (e) => { try { sock.destroy(); } catch (_) {} reject(e); };
    sock.on('timeout', () => fail(new Error('SOCKS5 proxy timed out')));
    sock.on('error', fail);
    sock.on('connect', () => {
      sock.write(username ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0]));
    });
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        if (stage === 0) {
          if (buf.length < 2) return;
          if (buf[0] !== 5) return fail(new Error('SOCKS5 proxy did not respond correctly'));
          const method = buf[1]; buf = buf.subarray(2);
          if (method === 2) {
            const u = Buffer.from(username); const p = Buffer.from(password);
            sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
            stage = 1;
          } else if (method === 0) { stage = 2; sendConnect(); } else return fail(new Error('SOCKS5 proxy refused the connection'));
        } else if (stage === 1) {
          if (buf.length < 2) return;
          if (buf[1] !== 0) return fail(new Error('Proxy username or password was rejected'));
          buf = buf.subarray(2); stage = 2; sendConnect();
        } else if (stage === 2) {
          if (buf.length < 4) return;
          if (buf[1] !== 0) return fail(new Error('SOCKS5 proxy could not connect'));
          const atyp = buf[3];
          let need = 4 + 2;
          if (atyp === 1) need += 4;
          else if (atyp === 3) { if (buf.length < 5) return; need += 1 + buf[4]; }
          else if (atyp === 4) need += 16;
          if (buf.length < need) return;
          const rest = buf.subarray(need);
          sock.removeListener('data', onData);
          sock.setTimeout(0);
          resolve({ socket: sock, rest });
        }
      } catch (e) { fail(e); }
    };
    function sendConnect() {
      const th = Buffer.from(String(targetHost));
      const portBuf = Buffer.alloc(2); portBuf.writeUInt16BE(parseInt(targetPort, 10));
      sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, th.length]), th, portBuf]));
    }
    sock.on('data', onData);
  });
}
function readHttpHead(socket, initial) {
  return new Promise((resolve, reject) => {
    let buf = initial || Buffer.alloc(0);
    const check = () => {
      const idx = buf.indexOf('\r\n\r\n');
      if (idx >= 0) { cleanup(); resolve({ head: buf.subarray(0, idx).toString('utf8'), rest: buf.subarray(idx + 4) }); return true; }
      if (buf.length > 65536) { cleanup(); reject(new Error('response too large')); return true; }
      return false;
    };
    const onData = (c) => { buf = Buffer.concat([buf, c]); check(); };
    const onErr = (e) => { cleanup(); reject(e); };
    const cleanup = () => { socket.removeListener('data', onData); socket.removeListener('error', onErr); };
    if (!check()) { socket.on('data', onData); socket.on('error', onErr); }
  });
}
async function upstreamTunnel(detail, targetHost, targetPort) {
  // Socket already tunnelled to target via upstream proxy (auth applied).
  const type = String(detail.type || 'HTTP').toUpperCase();
  if (type === 'SOCKS5') {
    const { socket, rest } = await socks5Connect(detail, targetHost, targetPort);
    if (rest.length) socket.unshift(rest);
    return socket;
  }
  const sock = net.createConnection({ host: detail.host, port: parseInt(detail.port, 10) });
  sock.setTimeout(25000);
  await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject); sock.once('timeout', () => reject(new Error('proxy timed out'))); });
  let auth = '';
  if (detail.username) auth = 'Proxy-Authorization: Basic ' + Buffer.from(`${detail.username}:${detail.password || ''}`).toString('base64') + '\r\n';
  sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}Proxy-Connection: keep-alive\r\n\r\n`);
  const { head, rest } = await readHttpHead(sock);
  const status = (head.split(' ')[1] || '');
  if (status !== '200') { try { sock.destroy(); } catch (_) {} throw new Error('proxy CONNECT failed: ' + head.split('\r\n')[0]); }
  sock.setTimeout(0);
  if (rest.length) sock.unshift(rest);
  return sock;
}
class LocalProxyForwarder {
  /* Local 127.0.0.1 proxy that adds the real proxy login itself, so the
   * browser never shows a username/password dialog. Credentials stay in
   * memory only; nothing is written to disk. */
  constructor(detail) {
    this.detail = detail;
    this.server = net.createServer((client) => this._handle(client));
    this.localPort = 0;
  }
  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => { this.localPort = this.server.address().port; resolve(this.localPort); });
    });
  }
  stop() { try { this.server.close(); } catch (_) {} }
  async _handle(client) {
    let upstream = null;
    try {
      client.setTimeout(25000);
      const { head, rest } = await readHttpHead(client);
      const lines = head.split('\r\n');
      const parts = lines[0].split(' ');
      const method = (parts[0] || '').toUpperCase();
      const target = parts[1] || '';
      if (method === 'CONNECT') {
        const idx = target.lastIndexOf(':');
        const host = target.slice(0, idx);
        const port = parseInt(target.slice(idx + 1), 10) || 443;
        upstream = await upstreamTunnel(this.detail, host, port);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) upstream.write(rest);
      } else {
        const parsed = new URL(target);
        const host = parsed.hostname;
        const port = parseInt(parsed.port, 10) || 80;
        const type = String(this.detail.type || 'HTTP').toUpperCase();
        if (type === 'SOCKS5') {
          upstream = await upstreamTunnel(this.detail, host, port);
          lines[0] = `${method} ${parsed.pathname || '/'}${parsed.search || ''} ${parts[2] || 'HTTP/1.1'}`;
          upstream.write(Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n'), rest]));
        } else {
          upstream = net.createConnection({ host: this.detail.host, port: parseInt(this.detail.port, 10) });
          upstream.setTimeout(25000);
          await new Promise((resolve, reject) => { upstream.once('connect', resolve); upstream.once('error', reject); });
          let auth = '';
          if (this.detail.username) auth = 'Proxy-Authorization: Basic ' + Buffer.from(`${this.detail.username}:${this.detail.password || ''}`).toString('base64') + '\r\n';
          const kept = lines.slice(1).filter((ln) => !ln.toLowerCase().startsWith('proxy-authorization:'));
          upstream.write(Buffer.concat([Buffer.from([lines[0], ...kept].join('\r\n') + '\r\n' + auth + '\r\n'), rest]));
        }
      }
      client.setTimeout(0);
      if (upstream) upstream.setTimeout(0);
      client.pipe(upstream); upstream.pipe(client);
      client.on('error', () => { try { upstream.destroy(); } catch (_) {} });
      upstream.on('error', () => { try { client.destroy(); } catch (_) {} });
    } catch (_) {
      try { client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); } catch (_) {}
      if (upstream) try { upstream.destroy(); } catch (_) {}
    }
  }
}

function parseProxyDetail(detail) {
  if (detail && typeof detail === 'object') return detail;
  const text = String(detail || '').trim();
  if (!text) return {};
  try {
    const u = new URL(text.includes('://') ? text : 'http://' + text);
    return { type: u.protocol.replace(':', '').toUpperCase(), host: u.hostname,
      port: u.port, username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || '') };
  } catch (_) { return {}; }
}

async function checkProxyConnection(detail) {
  detail = parseProxyDetail(detail);
  const ptype = String(detail.type || '').trim();
  const host = String(detail.host || '').trim();
  const portText = String(detail.port || '').trim();
  if (ptype === '' || ptype === 'No proxy') return { ok: false, error: 'Select a proxy type first (HTTP or SOCKS5).' };
  if (ptype.toUpperCase() === 'SSH') return { ok: false, error: 'SSH proxy checking is not supported yet. Use HTTP or SOCKS5.' };
  if (!host || !portText) return { ok: false, error: 'Enter the proxy host and port first.' };
  const port = parseInt(portText, 10);
  if (!port || port < 1 || port > 65535) return { ok: false, error: 'Port must be a number between 1 and 65535.' };
  const fields = 'status,message,country,countryCode,regionName,city,lat,lon,isp,query,timezone,proxy,hosting';
  const started = Date.now();
  let data;
  try {
    const tunnel = await upstreamTunnel(
      { type: ptype, host, port, username: detail.username || '', password: detail.password || '' },
      'ip-api.com', 80);
    const body = await new Promise((resolve, reject) => {
      const chunks = [];
      tunnel.setTimeout(25000);
      tunnel.on('data', (c) => chunks.push(c));
      tunnel.on('end', () => resolve(Buffer.concat(chunks)));
      tunnel.on('error', reject);
      tunnel.on('timeout', () => { try { tunnel.destroy(); } catch (_) {} reject(new Error('proxy check timed out')); });
      tunnel.write(`GET /json/?fields=${fields} HTTP/1.0\r\nHost: ip-api.com\r\nUser-Agent: OrbitBrowser/1.0\r\nConnection: close\r\n\r\n`);
    });
    const text = body.toString('utf8');
    data = JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4));
  } catch (e) {
    let msg = String((e && e.message) || e);
    if (msg.includes('407')) msg = 'Proxy username or password was rejected (407).';
    return { ok: false, error: 'Proxy check failed: ' + msg };
  }
  if (!data || data.status !== 'success') {
    return { ok: false, error: 'Proxy connected, but location check failed: ' + ((data && data.message) || 'unknown error') };
  }
  return { ok: true, ip: data.query || '', country: data.country || '', country_code: data.countryCode || '',
    region: data.regionName || '', city: data.city || '', isp: data.isp || '', timezone: data.timezone || '',
    proxy: Boolean(data.proxy), hosting: Boolean(data.hosting), lat: data.lat, lon: data.lon,
    seconds: Math.round((Date.now() - started) / 100) / 10 };
}
function proxyAuthExtensionDir(proxy, profileId) {
  // MV3 extension answering only the proxy auth challenge (kept for the
  // direct --proxy-server route; the forwarder route is the default).
  const username = String((proxy || {}).username || '').trim();
  if (!username) return null;
  try {
    const dest = path.join(USER_DIR, 'proxy-auth', 'profile-' + String(profileId || 'orbit').replace(/[^a-zA-Z0-9]/g, '').slice(0, 24));
    fs.mkdirSync(dest, { recursive: true });
    const manifest = { manifest_version: 3, name: 'Orbit Proxy Auth', version: '1.0.0',
      description: 'Fills saved proxy credentials automatically.',
      permissions: ['webRequest', 'webRequestAuthProvider', 'alarms'],
      host_permissions: ['<all_urls>'], background: { service_worker: 'background.js' } };
    const creds = JSON.stringify({ username, password: String(proxy.password || '') });
    const background = 'const CREDS = ' + creds + ';\n' +
      'chrome.webRequest.onAuthRequired.addListener(\n' +
      '  (details, asyncCallback) => {\n' +
      '    if (!details.isProxy) { asyncCallback({}); return; }\n' +
      '    asyncCallback({ authCredentials: CREDS });\n' +
      '  }, { urls: ["<all_urls>"] }, ["asyncBlocking"]);\n' +
      'chrome.alarms.create("proxy-auth-keepalive", { periodInMinutes: 1 });\n' +
      'chrome.alarms.onAlarm.addListener(() => {});\n';
    for (const [name, text] of [['manifest.json', JSON.stringify(manifest, null, 2) + '\n'], ['background.js', background]]) {
      const p = path.join(dest, name);
      let current = null;
      try { current = fs.readFileSync(p, 'utf8'); } catch (_) {}
      if (current !== text) { fs.writeFileSync(p + '.orbit-new', text, 'utf8'); fs.renameSync(p + '.orbit-new', p); }
    }
    return dest;
  } catch (_) { return null; }
}


/* ---------------- extension upload (zip / folder) ----------------
 * Uploaded extensions are COPIED into USER_DIR/extensions/<id> so the
 * original zip/folder can be moved or deleted afterwards. Manifest is
 * validated before anything is kept; bad uploads leave nothing behind. */
const EXT_MAX_FILES = 5000;
const EXT_MAX_BYTES = 200 * 1024 * 1024;

function extSlug(name) {
  const slug = String(name || 'extension').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || 'extension';
}
function readManifest(dir) {
  const file = path.join(dir, 'manifest.json');
  if (!fs.existsSync(file)) {
    throw new Error('No manifest.json found. Choose the extension folder itself (the one containing manifest.json), or a .zip of that folder.');
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error('manifest.json is not valid JSON: ' + e.message);
  }
  if (!manifest || typeof manifest !== 'object') throw new Error('manifest.json is empty or invalid.');
  if (![2, 3].includes(manifest.manifest_version)) {
    throw new Error('manifest.json must have manifest_version 2 or 3 (found: ' +
      JSON.stringify(manifest.manifest_version === undefined ? 'missing' : manifest.manifest_version) + ').');
  }
  if (!String(manifest.name || '').trim()) throw new Error('manifest.json has no extension name.');
  if (!String(manifest.version || '').trim()) throw new Error('manifest.json has no version.');
  return manifest;
}
function resolveManifestText(dir, manifest, value) {
  // "__MSG_appName__" -> _locales/<default_locale>/messages.json
  const m = /^__MSG_([A-Za-z0-9_@]+)__$/.exec(String(value || '').trim());
  if (!m) return String(value || '').trim();
  const locales = [manifest.default_locale, 'en', 'en_US'].filter(Boolean);
  for (const loc of locales) {
    try {
      const msgs = JSON.parse(fs.readFileSync(path.join(dir, '_locales', loc, 'messages.json'), 'utf8'));
      const hit = msgs[m[1]] || msgs[Object.keys(msgs).find((k) => k.toLowerCase() === m[1].toLowerCase())];
      if (hit && hit.message) return String(hit.message).trim();
    } catch (_) {}
  }
  return m[1];
}
function findManifestRoot(dir) {
  // manifest at top, or inside exactly one nested folder (common zip shape).
  if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) {}
  const hits = entries.filter((e) => e.isDirectory() &&
    fs.existsSync(path.join(dir, e.name, 'manifest.json')));
  if (hits.length === 1) return path.join(dir, hits[0].name);
  if (hits.length > 1) {
    throw new Error('This upload contains ' + hits.length + ' extensions. Upload one extension at a time.');
  }
  throw new Error('No manifest.json found in this upload. Choose the extension folder itself, or a .zip of that folder.');
}
function copyExtensionTree(src, dest) {
  let files = 0; let bytes = 0;
  const walk = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === '__MACOSX' || e.name === '.DS_Store') continue;
      const s = path.join(from, e.name); const d = path.join(to, e.name);
      if (e.isDirectory()) { walk(s, d); continue; }
      if (!e.isFile()) continue; // symlinks/special files are never copied
      files += 1; bytes += fs.statSync(s).size;
      if (files > EXT_MAX_FILES) throw new Error('Extension has too many files (max ' + EXT_MAX_FILES + ').');
      if (bytes > EXT_MAX_BYTES) throw new Error('Extension is too large (max 200 MB).');
      fs.copyFileSync(s, d);
    }
  };
  walk(src, dest);
  return { files, bytes };
}
function extractZip(zipPath, destDir) {
  // Minimal safe unzip (store + deflate) with Node built-ins only.
  const buf = fs.readFileSync(zipPath);
  if (buf.length < 22) throw new Error('This file is not a valid .zip. Upload the extension as a .zip or choose its folder.');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('This file is not a valid .zip. Upload the extension as a .zip or choose its folder.');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || off === 0xffffffff) throw new Error('This .zip is too large (ZIP64). Upload the extension folder instead.');
  if (count > EXT_MAX_FILES) throw new Error('Extension has too many files (max ' + EXT_MAX_FILES + ').');
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) {
      throw new Error('This .zip file is damaged. Please create the zip again and retry.');
    }
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const rawSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen).replace(/\\/g, '/');
    off += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/') || name.split('/').includes('__MACOSX')) continue;
    const parts = name.split('/').filter((x) => x && x !== '.');
    if (!parts.length || parts.some((x) => x === '..') || /^[a-zA-Z]:/.test(name) || name.startsWith('/')) {
      throw new Error('This .zip contains an unsafe file path (' + name + '). Upload refused.');
    }
    if (flags & 0x1) throw new Error('This .zip is password-protected. Upload an unprotected zip or the folder.');
    total += rawSize;
    if (total > EXT_MAX_BYTES) throw new Error('Extension is too large (max 200 MB).');
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error('This .zip file is damaged. Please create the zip again and retry.');
    }
    const dataStart = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    const comp = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) {
      try { data = zlib.inflateRawSync(comp, { maxOutputLength: EXT_MAX_BYTES }); }
      catch (_) { throw new Error('This .zip file is damaged. Please create the zip again and retry.'); }
    } else {
      throw new Error('This .zip uses an unsupported compression method. Re-zip it normally or upload the folder.');
    }
    if (data.length !== rawSize) throw new Error('This .zip file is damaged. Please create the zip again and retry.');
    const target = path.join(destDir, ...parts);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}
function installExtensionFromPath(sourcePath) {
  const src = String(sourcePath || '').trim();
  if (!src) throw new Error('No file or folder was chosen.');
  if (!fs.existsSync(src)) throw new Error('That file or folder no longer exists: ' + src);
  ensureDirs();
  const stamp = Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const staging = path.join(EXTENSIONS_DIR, '.upload-' + stamp);
  let dest = null;
  try {
    let root;
    if (fs.statSync(src).isDirectory()) {
      root = findManifestRoot(src);
    } else if (/\.zip$/i.test(src)) {
      fs.mkdirSync(staging, { recursive: true });
      extractZip(src, staging);
      root = findManifestRoot(staging);
    } else {
      throw new Error('Only a .zip file or an extension folder can be uploaded.');
    }
    const manifest = readManifest(root);
    const name = resolveManifestText(root, manifest, manifest.name) || path.basename(src);
    const id = 'ext-' + extSlug(name) + '-' + stamp;
    dest = path.join(EXTENSIONS_DIR, id);
    const copied = copyExtensionTree(root, dest);
    readManifest(dest); // copied copy must validate too
    return {
      id, name, path: dest,
      description: resolveManifestText(root, manifest, manifest.description || ''),
      version: String(manifest.version || ''),
      manifest_version: manifest.manifest_version,
      enabled: true, assigned: 'all', profiles: 'all',
      source: fs.statSync(src).isDirectory() ? 'folder-upload' : 'zip-upload',
      source_name: path.basename(src),
      files: copied.files, bytes: copied.bytes,
    };
  } catch (e) {
    if (dest) { try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {} }
    throw e;
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {}
  }
}
function validateExtensionFolder(folderPath) {
  const src = String(folderPath || '').trim();
  if (!src) throw new Error('Enter the extension folder path, or use Upload Zip / Upload Folder above.');
  if (/^https?:\/\//i.test(src)) {
    throw new Error('A store link cannot be loaded directly. Download the extension, then use Upload Zip or Upload Folder.');
  }
  if (!fs.existsSync(src)) throw new Error('Folder not found: ' + src);
  if (!fs.statSync(src).isDirectory()) {
    throw new Error('That path is a file. Use Upload Zip for a .zip, or enter the extension folder path.');
  }
  const root = findManifestRoot(src);
  const manifest = readManifest(root);
  return {
    path: root,
    name: resolveManifestText(root, manifest, manifest.name),
    description: resolveManifestText(root, manifest, manifest.description || ''),
    version: String(manifest.version || ''),
    manifest_version: manifest.manifest_version,
  };
}
function removeUploadedExtension(extPath) {
  // Only ever delete inside our own extensions folder.
  const target = path.resolve(String(extPath || ''));
  const base = path.resolve(EXTENSIONS_DIR);
  if (target === base || !target.startsWith(base + path.sep)) return false;
  try { fs.rmSync(target, { recursive: true, force: true }); return true; } catch (_) { return false; }
}
function extensionAssignedTo(ext, profile) {
  if (!ext || ext.enabled === false) return false;
  if (ext.assigned === 'all' || ext.profiles === 'all') return true;
  if (Array.isArray(ext.assigned) && ext.assigned.includes(profile.id)) return true;
  if (Array.isArray(ext.profiles) && ext.profiles.includes(profile.id)) return true;
  return (profile.extensions || []).includes(ext.id);
}


function developerModeHelperDir(enabled) {
  // Tiny built-in helper: asks the browser itself to switch Developer
  // mode on/off for this profile (the pref is protected, so editing
  // profile files does not work). Loaded only as a launch extension.
  try {
    const dest = path.join(USER_DIR, 'dev-mode-helper');
    fs.mkdirSync(dest, { recursive: true });
    const manifest = { manifest_version: 3, name: 'Orbit Developer Mode', version: '1.0.0',
      description: 'Keeps Developer mode as set in Orbit Browser.',
      permissions: ['developerPrivate'],
      background: { service_worker: 'background.js' } };
    const background =
      'const WANT = ' + (enabled ? 'true' : 'false') + ';\n' +
      'function apply() {\n' +
      '  try {\n' +
      '    if (chrome.developerPrivate && chrome.developerPrivate.updateProfileConfiguration) {\n' +
      '      chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: WANT });\n' +
      '    }\n' +
      '  } catch (e) {}\n' +
      '}\n' +
      'chrome.runtime.onInstalled.addListener(apply);\n' +
      'chrome.runtime.onStartup.addListener(apply);\n' +
      'apply();\n';
    for (const [name, text] of [['manifest.json', JSON.stringify(manifest, null, 2) + '\n'],
                                ['background.js', background]]) {
      const fp = path.join(dest, name);
      let cur = null;
      try { cur = fs.readFileSync(fp, 'utf8'); } catch (_) {}
      if (cur !== text) { fs.writeFileSync(fp + '.orbit-new', text, 'utf8'); fs.renameSync(fp + '.orbit-new', fp); }
    }
    return dest;
  } catch (_) { return null; }
}

/* ---------------- profile launch flags ---------------- */
async function buildLaunch(profile, data, forwarderPort) {
  // Returns { flags, startUrl, proxyUsed, proxy } — forwarder started by caller.
  const seed = profileSeed(profile);
  profile.seed = seed;
  const fp = profile.fingerprint || {};
  let [sw, sh] = aliasResolution(seed);
  const isMobile = String(fp.device || '').toLowerCase() === 'mobile';
  const parseRes = (text) => {
    const m = String(text || '').toLowerCase().match(/^(\d+)x(\d+)$/);
    if (m) { sw = parseInt(m[1], 10); sh = parseInt(m[2], 10); }
  };
  if (isMobile) parseRes(fp.resolution);
  if (fp.mode === 'custom') parseRes(fp.resolution);
  const cores = capCores(aliasCores(fp.cpu || fp.cores || 8, seed), os.cpus().length);
  const anchor = aliasAnchor(String(fp.gpu || fp.gpu_vendor || ''), seed);
  const profileDir = path.join(PROFILES_DIR, String(profile.id));
  fs.mkdirSync(profileDir, { recursive: true });
  let proxy = parseProxyDetail(profile.proxy_detail || (profile.proxy && profile.proxy.detail) || {});
  if (profile.proxy && profile.proxy.enabled === false) profile.proxy_enabled = false;
  const proxyUsed = Boolean(proxy && typeof proxy === 'object' && proxy.host &&
    !['', 'No proxy', 'SSH'].includes(String(proxy.type || '')) && profile.proxy_enabled !== false);
  let proxyGeo = null;
  if (proxyUsed) [proxy, proxyGeo] = await prepareProxyGeo(proxy, profile.id);
  const exitGeo = proxyUsed ? proxyGeo : await directGeo();
  let [geoTz, geoLoc] = resolveGeo(fp, proxyUsed ? proxy : {});
  if (exitGeo) {
    if (['', 'Based on IP'].includes(String(fp.timezone || '')) && exitGeo.timezone) geoTz = exitGeo.timezone;
    const code = String(exitGeo.country_code || '').toLowerCase();
    if (['', 'Based on IP'].includes(String(fp.language || ''))) {
      if (COUNTRY_GEO[code]) geoLoc = COUNTRY_GEO[code][1];
      else if (/^[a-z]{2}$/.test(code)) geoLoc = `en-${code.toUpperCase()}`;
    }
  }
  applyProfilePrefs(profileDir, proxyUsed, geoLoc,
    Boolean(data.settings && data.settings.developer_mode === true));
  const flags = [`--user-data-dir=${profileDir}`, '--profile-directory=Default',
    '--no-first-run', '--no-default-browser-check', '--disable-infobars',
    '--disable-session-crashed-bubble', '--hide-crash-restore-bubble',
    '--window-position=0,0',
    isMobile ? '--window-size=540,960' : `--window-size=${Math.min(sw, 1920)},${Math.min(Math.max(sh - 40, 400), 1040)}`,
    '--force-device-scale-factor=1',
    `--fingerprint=${seed}`, '--fingerprint-platform=windows',
    '--fingerprint-timezone=' + geoTz,
    '--fingerprint-locale=' + geoLoc,
    `--fingerprint-screen-width=${sw}`, `--fingerprint-screen-height=${sh}`,
    `--fingerprint-hardware-concurrency=${cores}`,
    '--fingerprint-noise', `--fingerprint-anchor=${anchor}`];
  const mem = parseInt(fp.memory, 10) || 8;
  flags.push(`--fingerprint-device-memory=${capDeviceMemory(mem, os.totalmem() / (1024 ** 3))}`);
  if (exitGeo && exitGeo.lat !== undefined && exitGeo.lat !== null && exitGeo.lon !== undefined && exitGeo.lon !== null) {
    flags.push(`--fingerprint-geolocation=${exitGeo.lat},${exitGeo.lon},100`);
  }
  if (exitGeo && exitGeo.ip) flags.push(`--fingerprint-webrtc-ip=${exitGeo.ip}`);
  const extDirs = [];
  const developerMode = Boolean(data.settings && data.settings.developer_mode === true);
  for (const e of (data.extensions || [])) {
    if (extensionAssignedTo(e, profile) && e.path &&
        fs.existsSync(path.join(String(e.path), 'manifest.json'))) {
      extDirs.push(String(e.path));
    }
  }
  return { flags, extDirs, proxyUsed, proxy, profileDir, developerMode,
    startUrl: String(profile.startup || profile.start_url || 'about:blank') };
}

/* ---------------- auto-update ---------------- */
function versionTuple(v) {
  return String(v || '0').split('.').map((part) => parseInt(part.replace(/\D/g, ''), 10) || 0);
}
function versionNewer(latest, current) {
  const a = versionTuple(latest); const b = versionTuple(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}
async function checkForUpdate() {
  const info = await httpGetJson(APP_VERSION_URL + '?v=' + APP_VERSION, 20000);
  if (!info) throw new Error('Could not check for updates. Please check your internet and try again.');
  const latest = String(info.latest_version || info.version || '');
  const available = Boolean(latest && versionNewer(latest, APP_VERSION) && (info.download_url || info.sha256 !== undefined));
  return { available, current: APP_VERSION, latest, info };
}
async function downloadUpdate(info, onProgress) {
  let url = String((info && info.download_url) || '');
  if (!url) url = APP_DOWNLOAD_URL;
  if (url.startsWith('/')) url = SERVER_URL + url;
  const expected = String((info && info.sha256) || '').toLowerCase();
  const tmp = path.join(USER_DIR, 'OrbitBrowser-Setup-update.exe');
  const { sha256 } = await downloadFile(url, tmp, (pct) => { if (onProgress) onProgress(pct); });
  if (expected && sha256.toLowerCase() !== expected) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw new Error('Update verification failed. Please try again.');
  }
  return tmp;
}

module.exports = {
  APP_VERSION, SERVER_URL, ENGINE_VERSION, ENGINE_ZIP_SHA256,
  USER_DIR, DATA_FILE, CACHE_DIR, ENGINE_DIR, ENGINE_EXE, PROFILES_DIR, EXTENSIONS_DIR,
  ensureDirs, nowStr, fmtBytes, sha256Hex,
  defaultData, loadData, saveData, normalizeProfileLists,
  todayUsage, usageResetHoursLeft, bumpUsage, isServerUser, planLimits, isOwnerAccount,
  serverRequest,
  SENSITIVE_FIELDS, deriveSyncKey, encryptSession, decryptSession,
  readSessionEnc, harvestProfileSession, restoreProfileSession, sessionNeedsRestore,
  recoverProfileSession, hasLocalSessionFiles, syncKeyId,
  localSessionMtime, readSessionMarker, planMissingSessionUploads,
  publicProfileData, sessionEncPath, sessionMarkerPath, computeSyncStatus,
  normalizePlainCookies, toCdpCookieParams, plainHasLoginCookie, shouldPreserveLoginSession,
  encryptCookieValueV10, decryptCookieValueV10,
  exportPlainCookies, plainCookiesFromBlob, markPlainApplied, plainNeedsApply,
  clearProfileCache, clearCache, dirSize,
  engineInstalled, downloadEngine, downloadFile,
  profileSeed, aliasResolution, aliasCores, capCores, capDeviceMemory, aliasAnchor,
  applyRunningStatus, buildFocusWindowScript,
  resolveGeo, directGeo, stickyProxyDetail, prepareProxyGeo, applyProfilePrefs,
  LocalProxyForwarder, checkProxyConnection, proxyAuthExtensionDir,
  buildLaunch, versionNewer, checkForUpdate, downloadUpdate,
  installExtensionFromPath, validateExtensionFolder, removeUploadedExtension, extensionAssignedTo,
  developerModeHelperDir,
};
