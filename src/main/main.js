'use strict';
/* Orbit Browser — Electron main process.
 * Fresh install: nothing preinstalled, engine bhi nahi. Pehla flow:
 * signup -> Welcome notification -> Download Engine notification
 * (percentage ke saath) -> engine complete honay se pehle Create/Open
 * profile blocked. Legacy Python data/engine import NAHI hota. */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { app, BrowserWindow, ipcMain, Notification, screen, safeStorage, dialog } = require('electron');
const core = require('./core');

const {
  APP_VERSION, SERVER_URL, ENGINE_VERSION, ENGINE_EXE, PROFILES_DIR,
  loadData, saveData, todayUsage, bumpUsage, usageResetHoursLeft,
  isServerUser, planLimits, isOwnerAccount, serverRequest,
  deriveSyncKey, encryptSession, decryptSession, readSessionEnc,
  harvestProfileSession, restoreProfileSession, sessionNeedsRestore, recoverProfileSession,
  planMissingSessionUploads, computeSyncStatus, plainCookiesFromBlob,
  markPlainApplied, plainNeedsApply, normalizePlainCookies, toCdpCookieParams, plainHasLoginCookie,
  publicProfileData, sessionEncPath, clearProfileCache, clearCache,
  engineInstalled, downloadEngine, buildLaunch, LocalProxyForwarder,
  checkProxyConnection, checkForUpdate, downloadUpdate, sha256Hex, nowStr, fmtBytes,
  installExtensionFromPath, validateExtensionFolder, removeUploadedExtension,
  applyRunningStatus, buildFocusWindowScript,
} = core;

app.setAppUserModelId('OrbitBrowser.App');

let win = null;
let data = loadData();
let syncKey = null; // memory only, kabhi file/log mein nahi
let loggedIn = false;
const running = new Map(); // profileId -> child process
const forwarders = new Map(); // profileId -> LocalProxyForwarder
let engineState = { status: engineInstalled() ? 'installed' : 'not_downloaded', progress: engineInstalled() ? 100 : 0, error: '' };
let engineDownloadPromise = null;
let updateInfo = null;
let syncStatus = { total: 0, synced: 0, pending: 0, missing: 0, percent: 100,
  uploading: false, lastSync: '', state: 'synced' };
let lastServerSessionSavedAt = {};
function publishSyncStatus() { send('sync:status', syncStatus); return syncStatus; }
function refreshSyncStatus(pendingIds, uploading) {
  const recycleIds = new Set((data.recycle || []).map((x) => x.id));
  const own = data.profiles.filter((x) => ownProfile(x) && !recycleIds.has(x.id));
  syncStatus = computeSyncStatus(own, lastServerSessionSavedAt, pendingIds || [],
    (data.server || {}).last_sync || '', uploading);
  return publishSyncStatus();
}

/* ---------------- window ---------------- */
function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function toast(title, body, icon) {
  send('toast', { title, body, icon: icon || 'check',
    type: icon === 'success' ? 'success' : (icon === 'warning' ? 'warning' : '') });
  windowsNotify(title, body);
}
function windowsNotify(title, body) {
  const settings = data.settings || {};
  if (settings.notifications === false || settings.windows_notifications === false) return;
  if (!Notification.isSupported()) return;
  try {
    new Notification({ title: 'Orbit Browser', body: `${title}\n${body}` }).show();
  } catch (_) {}
}
function setWindowMode(mode) {
  if (!win || win.isDestroyed()) return { ok: true, mode };
  if (mode === 'login') {
    if (win.isMaximized()) win.unmaximize();
    win.setMaximizable(false);
    win.setResizable(false);
    win.setMinimumSize(380, 420);
    win.setMaximumSize(380, 10000);
    win.setSize(380, Math.min(560, Math.max(440, win.getSize()[1])));
    win.center();
  } else {
    win.setMaximumSize(10000, 10000);
    win.setMinimumSize(960, 620);
    win.setResizable(true);
    win.setMaximizable(true);
    const work = screen.getPrimaryDisplay().workAreaSize;
    win.setSize(Math.min(1360, Math.max(960, work.width - 24)),
      Math.min(820, Math.max(620, work.height - 24)));
    win.center();
  }
  return { ok: true, mode };
}
function createWindow() {
  const restored = restoreSession();
  win = new BrowserWindow({
    width: 380,
    height: 520,
    show: false,
    title: 'Orbit Browser',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setAlwaysOnTop(false); // normal window: peeche click par peeche jaye
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  let shown = false;
  const showWin = () => {
    if (shown || !win || win.isDestroyed()) return;
    shown = true;
    setWindowMode(restored ? 'main' : 'login');
    win.show();
    win.focus();
    if (restored) {
      setTimeout(() => welcomeThenEngine(), 400);
      syncDown().then(() => send('data:refresh', {})).catch(() => {});
    }
    checkUpdateQuiet();
  };
  win.once('ready-to-show', showWin);
  win.webContents.once('did-finish-load', () => setTimeout(showWin, 300));
  setTimeout(showWin, 4000); // GPU/ready-to-show hang par bhi window aaye
  let lastFocusSync = 0;
  win.on('focus', () => {
    send('account:refresh-plan', {});
    if (loggedIn && Date.now() - lastFocusSync > 15000) {
      lastFocusSync = Date.now();
      syncDown().then(() => send('data:refresh', {})).catch(() => {});
    }
  });
  win.on('closed', () => { win = null; });
}

/* ---------------- session (stay signed in until Logout) ---------------- */
function saveSession(email, name) {
  const session = { signed_in: true, email, name };
  if (syncKey) {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        session.sync_key_safe = safeStorage.encryptString(syncKey.toString('base64')).toString('base64');
      }
    } catch (_) { /* signed-in rahega, sirf sync key save nahi hogi */ }
  }
  data.session = session;
}
function restoreSession() {
  const session = data.session || {};
  if (!session.signed_in) return false;
  const email = String(session.email || '').trim().toLowerCase();
  if (!email) return false;
  const account = (data.accounts || []).find((a) => String(a.email || '').toLowerCase() === email);
  const serverOk = Boolean((data.server || {}).token) && email === (data.server || {}).email;
  if (!account && !serverOk) return false;
  const name = session.name || (account || {}).name || email.split('@')[0];
  data.user = email;
  data.current_user = Object.assign({}, data.current_user, { name, email });
  syncKey = null;
  if (session.sync_key_safe) {
    try {
      const key = Buffer.from(safeStorage.decryptString(Buffer.from(session.sync_key_safe, 'base64')), 'base64');
      if (key.length === 32) syncKey = key;
    } catch (_) {}
  }
  loggedIn = true;
  return true;
}
function welcomeThenEngine() {
  // Renderer enterApp() hi ek Welcome aur, engine na ho to, Download Engine
  // notification bhejta hai. Main process se dobara bhejne par do Welcome
  // ek saath aatay thay, is liye yahan jaan boojh kar kuch nahi bhejna.
}

/* ---------------- server sync ---------------- */
function ownProfile(p) {
  const me = (data.server || {}).user_id || '';
  const owner = p.server_user_id || '';
  const email = p.owner_email || '';
  return (!owner && (email === '' || email === (data.server || {}).email)) || (me && owner === me);
}
async function syncUp(profiles, forceEmptyIds) {
  if (!isServerUser(data)) return { ok: false, error: 'not signed in to server' };
  const list = (profiles || data.profiles.filter(ownProfile)).filter(ownProfile);
  if (!list.length) return { ok: true, saved: 0 };
  const force = new Set(forceEmptyIds || []);
  const batch = [];
  const settingsOnly = [];
  for (const p of list) {
    const blob = readSessionEnc(p.id);
    const ms = (v) => parseInt(v, 10) || 0;
    const cleared = force.has(p.id) ||
      (ms(p.logged_out_at) > 0 && ms(p.logged_out_at) >= ms(p.session_saved_at));
    const serverMeta = lastServerSessionSavedAt[p.id];
    const serverPlainV3 = Boolean(serverMeta && typeof serverMeta === 'object' &&
      serverMeta.has_plain && (parseInt(serverMeta.v, 10) || 0) >= 3);
    const localPlainV3 = Boolean(blob && blob.has_plain && (parseInt(blob.v, 10) || 0) >= 3);
    if (blob && blob.enc && !cleared && serverPlainV3 && !localPlainV3) {
      settingsOnly.push(p); // purana format server ki plain session na giraye
    } else if (blob && blob.enc && !cleared) {
      batch.push({ id: p.id, name: p.name, data: publicProfileData(p),
        cookies: { v: parseInt(blob.v, 10) || 2, saved_at: ms(blob.saved_at), has_plain: Boolean(blob.has_plain), enc: blob.enc } });
    } else if (cleared || !p.server_user_id) {
      batch.push({ id: p.id, name: p.name, data: publicProfileData(p), cookies: [] });
    } else {
      settingsOnly.push(p); // server session jo dikhai nahi de, wipe nahi karna
    }
  }
  let saved = 0;
  const token = data.server.token;
  if (batch.length) {
    const { status, resp } = await serverRequest('PUT', '/api/sync', { profiles: batch }, token);
    if (!resp.ok) return { ok: false, error: resp.error || `sync failed (${status})`, code: resp.code };
    saved += parseInt(resp.saved, 10) || 0;
  }
  for (const p of settingsOnly) {
    const { status, resp } = await serverRequest('PUT', `/api/profiles/${encodeURIComponent(p.id)}`,
      { name: p.name, data: publicProfileData(p) }, token);
    if (!resp.ok) return { ok: false, error: resp.error || `profile save failed (${status})`, code: resp.code };
    saved += 1;
  }
  const me = (data.server || {}).user_id || '';
  for (const p of list) {
    p.owner_email = data.server.email;
    if (me) p.server_user_id = me;
    p.synced_at = Date.now();
  }
  data.server.last_sync = nowStr();
  saveData(data);
  return { ok: true, saved };
}
function applyServerPlan(resp) {
  if (!resp || !resp.ok) return false;
  const srv = data.server || (data.server = { url: SERVER_URL, token: '', email: '' });
  srv.user_id = (resp.user || {}).id || srv.user_id || '';
  srv.role = (resp.user || {}).role || srv.role || '';
  srv.plan = resp.plan || (resp.user || {}).plan || 'free';
  srv.limits = resp.limits || (resp.user || {}).limits || {};
  srv.usage = resp.usage || srv.usage || {};
  srv.plan_expires = resp.plan_expires || (resp.user || {}).plan_expires || null;
  // Renderer jo plan/quota dikhata hai wo bhi server se fresh rakho.
  // Pehle sirf data.server update hota tha, data.plan purana Free reh jata tha,
  // is liye admin panel se Unlimited dene ke baad bhi app old plan dikhati thi.
  data.plan = srv.plan;
  const lim = srv.limits || {};
  data.customLimits = {
    profiles: lim.profiles !== undefined ? lim.profiles : 5,
    newPerDay: lim.new_per_day !== undefined ? lim.new_per_day : 5,
    openingsPerDay: lim.opens_per_day !== undefined ? lim.opens_per_day : 20,
    team: lim.team !== undefined ? lim.team : 1,
  };
  data.plan_expires = srv.plan_expires;
  saveData(data);
  return true;
}
async function refreshAccountPlan() {
  if (!isServerUser(data)) return { ok: false, error: 'not signed in to server', data };
  try {
    const { status, resp } = await serverRequest('GET', '/api/me', null, data.server.token, 12000);
    if (!resp.ok) return { ok: false, status, error: resp.error || 'plan refresh failed', data };
    applyServerPlan(resp);
    return { ok: true, plan: data.plan, limits: data.customLimits,
      plan_expires: data.plan_expires || null, usage: (data.server || {}).usage || {}, data };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), data };
  }
}
async function syncDown() {
  if (!isServerUser(data)) return { ok: false, error: 'not signed in to server' };
  const token = data.server.token;
  const me = await serverRequest('GET', '/api/me', null, token);
  if (me.resp.ok) applyServerPlan(me.resp);
  const { status, resp } = await serverRequest('GET', '/api/sync', null, token);
  if (!resp.ok) return { ok: false, error: resp.error || `sync failed (${status})` };
  const serverProfiles = resp.profiles || [];
  // Server par kis profile ki session blob hai aur kitni nayi hai —
  // missing-session upload plan isi se banta hai.
  const serverSessionSavedAt = {};
  for (const sp of serverProfiles) {
    serverSessionSavedAt[sp.id] = (sp.cookies && typeof sp.cookies === 'object' && sp.cookies.enc)
      ? { saved_at: parseInt(sp.cookies.saved_at, 10) || 0, has_plain: Boolean(sp.cookies.has_plain), v: parseInt(sp.cookies.v, 10) || 0 } : 0;
  }
  lastServerSessionSavedAt = serverSessionSavedAt;
  const localById = new Map(data.profiles.map((p) => [p.id, p]));
  // Recycle Bin wali profile server par rehti hai taake restore ho sakay,
  // lekin sync usay wapas Browser Profiles mein nahi daalay gi — yahi
  // dono-jagah duplicate glitch ki wajah thi.
  const recycleIds = new Set((data.recycle || []).map((p) => p.id));
  let downloaded = 0;
  for (const sp of serverProfiles) {
    if (recycleIds.has(sp.id)) continue;
    const incoming = Object.assign({}, sp.data || {});
    incoming.id = sp.id;
    incoming.name = sp.name || incoming.name || 'Profile';
    incoming.server_user_id = sp.user_id || '';
    // Server status hamesha 'Ready' hota hai; running profile ka status
    // sync se overwrite nahi hona chahiye warna Close button gayab ho jata hai.
    delete incoming.status;
    const local = localById.get(sp.id);
    let profile;
    if (local) {
      for (const k of core.SENSITIVE_FIELDS) {
        if (local[k] && !incoming[k]) incoming[k] = local[k];
      }
      if (local.proxy_detail && incoming.proxy_detail && local.proxy_detail.password) {
        incoming.proxy_detail.password = local.proxy_detail.password;
      }
      Object.assign(local, incoming);
      profile = local;
    } else {
      for (const k of core.SENSITIVE_FIELDS) if (!(k in incoming)) incoming[k] = '';
      data.profiles.push(incoming);
      profile = incoming;
    }
    profile.status = running.has(profile.id) ? 'Running' : 'Ready';
    profile.owner_email = profile.server_user_id === (data.server || {}).user_id
      ? data.server.email : (profile.owner_email || '');
    const cookies = sp.cookies;
    if (cookies && typeof cookies === 'object' && cookies.enc) {
      const localBlob = readSessionEnc(profile.id);
      if (!localBlob || (parseInt(cookies.saved_at, 10) || 0) > (parseInt(localBlob.saved_at, 10) || 0)) {
        fs.mkdirSync(path.dirname(sessionEncPath(profile.id)), { recursive: true });
        fs.writeFileSync(sessionEncPath(profile.id), JSON.stringify(cookies), 'utf8');
        profile.session_saved_at = parseInt(cookies.saved_at, 10) || 0;
      }
    }
    downloaded += 1;
  }
  try {
    const team = await serverRequest('GET', '/api/team/members', null, token);
    if (team.resp.ok && team.resp.members && team.resp.members.length) {
      data.team = team.resp.members.map((m) => ({
        name: m.name || '', email: m.email || '',
        role: String(m.role || 'member').replace(/^./, (c) => c.toUpperCase()),
      }));
    }
  } catch (_) {}
  data.server.last_sync = nowStr();
  saveData(data);
  const serverIds = new Set(serverProfiles.map((sp) => sp.id));
  // Dashboard/server se delete ki gayi profile app mein wapas nahi aayegi:
  // jo profile pehle server par thi (server_user_id hai) aur ab server list
  // mein nahi, wo local se bhi hat jayegi. Sirf kabhi-sync-na-hui nayi
  // profile upload hogi.
  const beforeCount = data.profiles.length;
  data.profiles = data.profiles.filter((p) =>
    serverIds.has(p.id) || !p.server_user_id || !ownProfile(p));
  if (data.profiles.length !== beforeCount) saveData(data);
  const toPush = data.profiles.filter((p) => !serverIds.has(p.id) && ownProfile(p));
  let pushed = 0;
  if (toPush.length) {
    const up = await syncUp(toPush);
    pushed = up.ok ? (parseInt(up.saved, 10) || 0) : 0;
  }
  // Session recovery: password badal gaya ho (admin side se set) to server
  // blob purani key se hota hai. Jis profile ka local session is PC par hai,
  // usay nayi key se re-encrypt karke wapas sync kar do taake dusri device
  // par cookies khul jayen. Running profile chhodo (Cookies locked hoti
  // hain), local folder kabhi wipe nahi hota.
  let recovered = 0;
  if (syncKey) {
    const recoveredProfiles = [];
    for (const p of data.profiles) {
      if (!ownProfile(p) || recycleIds.has(p.id) || running.has(p.id)) continue;
      try {
        const r = recoverProfileSession(p, syncKey);
        if (r.status === 'recovered') recoveredProfiles.push(p);
      } catch (_) {}
    }
    if (recoveredProfiles.length) {
      saveData(data);
      const up = await syncUp(recoveredProfiles);
      recovered = up.ok ? recoveredProfiles.length : 0;
      if (up.ok) {
        for (const p of recoveredProfiles) {
          const blob = readSessionEnc(p.id);
          if (blob) serverSessionSavedAt[p.id] = { saved_at: parseInt(blob.saved_at, 10) || 0, has_plain: Boolean(blob.has_plain), v: parseInt(blob.v, 10) || 0 };
        }
      }
    }
  }
  // Missing sessions: jis profile ki local Cookies is PC par hain lekin
  // server par blob nahi/purana hai, usay queue mein ahista upload karo.
  // Yehi wajah thi ke dusri device par profiles khaali aati theen: band
  // profiles kabhi harvest hi nahi hoti theen. Login block nahi hota,
  // queue background mein chalti hai, running profile skip hoti hai.
  let sessionUploadsPlanned = 0;
  if (syncKey && !missingSessionUploadPromise) {
    const plan = planMissingSessionUploads(
      data.profiles.filter((p) => ownProfile(p) && !recycleIds.has(p.id)),
      serverSessionSavedAt, new Set(running.keys()), syncKey);
    sessionUploadsPlanned = plan.length;
    refreshSyncStatus(plan.map((x) => x.profile.id), plan.length > 0);
    if (plan.length) {
      missingSessionUploadPromise = uploadMissingSessions(plan)
        .catch(() => {})
        .finally(() => { missingSessionUploadPromise = null; });
    }
  }
  if (!sessionUploadsPlanned) refreshSyncStatus([], false);
  return { ok: true, downloaded, pushed, recovered, sessionUploadsPlanned, syncStatus };
}
let missingSessionUploadPromise = null;
async function uploadMissingSessions(plan) {
  let uploaded = 0;
  const pendingIds = plan.map((x) => x.profile.id);
  refreshSyncStatus(pendingIds, true);
  for (const item of plan) {
    const p = item.profile;
    if (running.has(p.id)) continue; // is doran khul gayi: disturb nahi
    try {
      if (item.action === 'harvest') {
        if (!harvestProfileSession(p, syncKey, item.plainCookies)) continue;
        saveData(data);
      }
      const up = await syncUp([p]);
      if (up.ok) {
        uploaded += 1;
        const blob = readSessionEnc(p.id);
        if (blob) lastServerSessionSavedAt[p.id] = { saved_at: parseInt(blob.saved_at, 10) || Date.now(), has_plain: Boolean(blob.has_plain), v: parseInt(blob.v, 10) || 0 };
      }
    } catch (_) { /* ek fail ho to baqi queue chalti rahe */ }
    const idx = pendingIds.indexOf(p.id);
    if (idx >= 0) pendingIds.splice(idx, 1);
    refreshSyncStatus(pendingIds, pendingIds.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (uploaded) send('data:refresh', {});
  return uploaded;
}
async function syncDelete(profile) {
  if (!isServerUser(data) || !ownProfile(profile)) return { ok: true, saved: 0 };
  const { status, resp } = await serverRequest('DELETE',
    `/api/profiles/${encodeURIComponent(profile.id)}`, null, data.server.token);
  return { ok: Boolean(resp.ok) || status === 404 };
}
async function serverOpenCount(profile) {
  if (!isServerUser(data) || !ownProfile(profile)) return { allowed: true, resp: {} };
  if (!profile.server_user_id) { try { await syncUp([profile]); } catch (_) {} }
  try {
    const { status, resp } = await serverRequest('POST',
      `/api/profiles/${encodeURIComponent(profile.id)}/open`, {}, data.server.token);
    if (resp.ok) {
      data.server.usage = data.server.usage || {};
      data.server.usage.opens_today = resp.opens_today !== undefined ? resp.opens_today : data.server.usage.opens_today;
      if (resp.limits) data.server.limits = resp.limits;
      saveData(data);
      return { allowed: true, resp };
    }
    if (status === 403) return { allowed: false, resp };
    return { allowed: true, resp }; // server masla: local open band nahi
  } catch (_) {
    return { allowed: true, resp: {} };
  }
}

/* ---------------- auth ---------------- */
async function finishLogin(email, name) {
  data.user = email;
  const cu = Object.assign({}, data.current_user);
  if (String(cu.email || '').toLowerCase() !== email) delete cu.picture;
  cu.name = name; cu.email = email;
  data.current_user = cu;
  saveSession(email, name);
  saveData(data);
  loggedIn = true;
  setWindowMode('main');
  if (isServerUser(data)) {
    try { await syncDown(); } catch (_) { /* chup chaap */ }
  }
  welcomeThenEngine();
  return { ok: true, user: { name, email }, data, engine: engineStatus() };
}
async function authLogin(payload) {
  const email = String((payload || {}).email || '').trim().toLowerCase();
  const password = String((payload || {}).password || '');
  if (!email || !password) return { ok: false, error: 'Please enter your email and password.' };
  const account = (data.accounts || []).find((a) => String(a.email || '').toLowerCase() === email);
  let name = null;
  syncKey = null;
  try {
    const { status, resp } = await serverRequest('POST', '/api/login', { email, password }, '', 12000);
    if (resp.ok) {
      name = (resp.user || {}).name || email.split('@')[0];
      data.server = { url: SERVER_URL, token: resp.token || '', email,
        user_id: (resp.user || {}).id || '', role: (resp.user || {}).role || '' };
      syncKey = deriveSyncKey(email, password);
    } else if (status === 400 || status === 401) {
      return { ok: false, error: 'Email or password is incorrect. If you are new, register first.' };
    }
  } catch (_) { /* offline: local account fallback neeche */ }
  if (name === null) {
    if (!account || account.password_hash !== sha256Hex(password)) {
      return { ok: false, error: 'Email or password is incorrect. If you are new, register first.' };
    }
    name = account.name || email.split('@')[0];
    if ((data.server || {}).email !== email) data.server = { url: SERVER_URL, token: '', email };
  }
  return finishLogin(email, name);
}
async function authSignup(payload) {
  const name = String((payload || {}).name || '').trim();
  const email = String((payload || {}).email || '').trim().toLowerCase();
  const password = String((payload || {}).password || '');
  if (!name || !email.includes('@') || password.length < 6) {
    return { ok: false, error: 'Please enter your name, a valid email and a password of at least 6 characters.' };
  }
  let serverOk = false;
  try {
    const { status, resp } = await serverRequest('POST', '/api/signup', { name, email, password }, '', 12000);
    if (status === 409) return { ok: false, error: 'An account with this email already exists. Please sign in.' };
    if (!resp.ok) return { ok: false, error: resp.error || 'Registration failed. Please try again.' };
    serverOk = true;
    data.server = { url: SERVER_URL, token: '', email };
  } catch (_) {
    if ((data.accounts || []).some((a) => String(a.email || '').toLowerCase() === email)) {
      return { ok: false, error: 'An account with this email already exists. Please sign in.' };
    }
  }
  if (!(data.accounts || []).some((a) => String(a.email || '').toLowerCase() === email)) {
    data.accounts = data.accounts || [];
    data.accounts.push({ name, email, password_hash: sha256Hex(password) });
  }
  if (!data.team.length) data.team = [{ name, email, role: 'Administrator' }];
  saveData(data);
  // Flow: signup -> seedha andar, Welcome phir Download Engine notification.
  if (serverOk) {
    const login = await authLogin({ email, password });
    if (login.ok) return Object.assign(login, { signedUp: true });
  }
  syncKey = null;
  const result = await finishLogin(email, name);
  return Object.assign(result, { signedUp: true, offline: !serverOk });
}
function authLogout() {
  loggedIn = false;
  syncKey = null;
  data.session = {};
  if (data.server) data.server.token = '';
  saveData(data);
  if ((data.settings || {}).auto_clear_cache !== false) clearCache();
  setWindowMode('login');
  return { ok: true, data };
}
async function changePassword(payload) {
  const email = String((data.current_user || {}).email || '').toLowerCase();
  const current = String((payload || {}).current_password || (payload || {}).currentPassword || '');
  const next = String((payload || {}).new_password || (payload || {}).newPassword || '');
  if (next.length < 6) return { ok: false, error: 'New password must be at least 6 characters.' };
  if (!current) return { ok: false, error: 'Please enter your current password.' };
  if (isServerUser(data)) {
    const oldKey = syncKey;
    const { status, resp } = await serverRequest('POST', '/api/change-password',
      { current_password: current, new_password: next }, data.server.token);
    if (!resp.ok) return { ok: false, error: resp.error || `Password could not be changed (${status}).` };
    const newKey = deriveSyncKey(email, next);
    for (const p of data.profiles) {
      if (!ownProfile(p)) continue;
      const blob = readSessionEnc(p.id);
      if (blob && blob.enc && oldKey) {
        try {
          blob.enc = encryptSession(newKey, p.id, decryptSession(oldKey, p.id, blob.enc));
          fs.writeFileSync(sessionEncPath(p.id), JSON.stringify(blob), 'utf8');
        } catch (_) {}
      }
    }
    syncKey = newKey;
    if ((data.session || {}).signed_in) saveSession(email, (data.current_user || {}).name || '');
    for (const a of data.accounts || []) {
      if (String(a.email || '').toLowerCase() === email) a.password_hash = sha256Hex(next);
    }
    saveData(data);
    syncUp().catch(() => {});
    return { ok: true };
  }
  const account = (data.accounts || []).find((a) => String(a.email || '').toLowerCase() === email);
  if (!account || account.password_hash !== sha256Hex(current)) {
    return { ok: false, error: 'Current password is incorrect.' };
  }
  account.password_hash = sha256Hex(next);
  saveData(data);
  return { ok: true };
}

/* ---------------- engine ---------------- */
function engineStatus() {
  const installed = engineInstalled();
  if (installed && engineState.status !== 'downloading') engineState = { status: 'installed', progress: 100, error: '' };
  return { ok: true, installed, status: engineState.status, progress: engineState.progress,
    percent: engineState.progress, downloading: engineState.status === 'downloading',
    error: engineState.error || '', version: ENGINE_VERSION };
}
async function startEngineDownload() {
  if (engineInstalled()) {
    data.engine = { status: 'installed', progress: 100 };
    saveData(data);
    send('engine:progress', engineStatus());
    return engineStatus();
  }
  if (engineDownloadPromise) return engineDownloadPromise;
  engineState = { status: 'downloading', progress: 0, error: '' };
  data.engine = { status: 'downloading', progress: 0 };
  saveData(data);
  engineDownloadPromise = (async () => {
    try {
      await downloadEngine((state) => {
        engineState = { status: state.status, progress: state.progress, error: '' };
        data.engine = { status: state.status === 'installed' ? 'installed' : 'downloading', progress: state.progress };
        saveData(data);
        send('engine:progress', engineStatus());
      });
      engineState = { status: 'installed', progress: 100, error: '' };
      data.engine = { status: 'installed', progress: 100 };
      saveData(data);
      send('engine:progress', engineStatus());
      toast('Engine download complete',
        'Orbit Browser engine is installed. You can now create and open profiles.', 'check');
      return engineStatus();
    } catch (e) {
      engineState = { status: 'error', progress: 0, error: e.message };
      data.engine = { status: 'not_downloaded', progress: 0 };
      saveData(data);
      send('engine:progress', engineStatus());
      toast('Engine download failed', e.message, 'warning');
      return Object.assign(engineStatus(), { ok: false, error: e.message });
    } finally {
      engineDownloadPromise = null;
    }
  })();
  return engineDownloadPromise;
}
const ENGINE_REQUIRED_MSG = 'Please download the browser engine first. New profiles are created and opened on the Orbit Browser engine after the download is complete.';

/* ---------------- data save (create-limit + engine gate + sync) ---------------- */
function handleDataSave(incoming) {
  if (!incoming || typeof incoming !== 'object') return { ok: false, error: 'Invalid data.' };
  const oldDeveloperMode = Boolean(data.settings && data.settings.developer_mode === true);
  const oldProfiles = new Map((data.profiles || []).map((p) => [p.id, p]));
  const oldRecycle = new Map((data.recycle || []).map((p) => [p.id, p]));
  const next = Object.assign({}, incoming);
  // Server token/session renderer se kabhi overwrite nahi honay dena.
  next.server = data.server;
  next.session = data.session;
  if (isServerUser(data)) { next.plan = data.plan; next.customLimits = data.customLimits; next.plan_expires = data.plan_expires; }
  next.accounts = data.accounts;
  if (!Array.isArray(next.profiles)) next.profiles = data.profiles;
  if (!Array.isArray(next.recycle)) next.recycle = data.recycle || [];
  // Ek ID sirf ek jagah: jo profile abhi Recycle Bin mein gayi hai wo
  // Browser Profiles se hatay gi; jo pehle se dono jagah thi (legacy
  // glitch) wo restored hai, us ki Recycle Bin duplicate entry hatay gi.
  const newlyRecycled = new Set(next.recycle.filter((p) => p && p.id && !oldRecycle.has(p.id)).map((p) => p.id));
  if (newlyRecycled.size) next.profiles = next.profiles.filter((p) => !newlyRecycled.has(p.id));
  core.normalizeProfileLists(next);
  // Renderer 'open'/'closed' bhejta hai; asal status running Map se lagao.
  applyRunningStatus(next.profiles, running.keys());
  const added = next.profiles.filter((p) => p && p.id && !oldProfiles.has(p.id));
  if (added.length) {
    if (!engineInstalled()) {
      toast('Download Engine First', ENGINE_REQUIRED_MSG, 'warning');
      return { ok: false, code: 'engine_required', error: ENGINE_REQUIRED_MSG, data };
    }
    const limits = planLimits(data);
    if (limits.profiles >= 0 && next.profiles.length > limits.profiles) {
      const msg = `Profile limit reached: ${limits.profiles} profiles on your plan. Upgrade your plan to create more profiles.`;
      toast('Profile limit reached', msg, 'warning');
      return { ok: false, code: 'limit', limit: 'profiles', used: oldProfiles.size, max: limits.profiles, error: msg, data };
    }
    const usageBefore = todayUsage(data);
    const incomingNew = next.usage && parseInt(next.usage.new, 10);
    const rendererCounted = !isNaN(incomingNew) && incomingNew >= (parseInt(usageBefore.new, 10) || 0) + added.length;
    if (limits.new >= 0 && (parseInt(usageBefore.new, 10) || 0) + added.length > limits.new && !isOwnerAccount(data)) {
      const msg = `Daily new profile limit reached: ${limits.new} new profiles in this 24-hour window. Limit resets in ${usageResetHoursLeft(data)} hours.`;
      toast('Daily new profile limit reached', msg, 'warning');
      return { ok: false, code: 'limit', limit: 'new', used: parseInt(usageBefore.new, 10) || 0, max: limits.new, error: msg, data };
    }
    data = next;
    if (!rendererCounted) {
      for (let i = 0; i < added.length; i++) bumpUsage(data, 'new');
    }
  } else {
    data = next;
  }
  saveData(data);
  const newDeveloperMode = Boolean(data.settings && data.settings.developer_mode === true);
  if (newDeveloperMode !== oldDeveloperMode) {
    // One toggle, every profile: open profiles update right away,
    // closed profiles get it automatically when they next open.
    for (const [profileId, child] of running.entries()) {
      applyDeveloperModeViaPipe(profileId, child, newDeveloperMode).catch(() => {});
    }
  }
  // Background sync: changed/new profiles up, deleted own profiles delete.
  if (isServerUser(data)) {
    const changed = data.profiles.filter((p) => {
      const old = oldProfiles.get(p.id);
      return !old || JSON.stringify(publicProfileData(old)) !== JSON.stringify(publicProfileData(p));
    });
    if (changed.length) syncUp(changed).catch(() => {});
    const nextIds = new Set(data.profiles.map((p) => p.id));
    for (const old of oldProfiles.values()) {
      if (!nextIds.has(old.id) && ownProfile(old) && !(data.recycle || []).some((r) => r.id === old.id)) {
        syncDelete(old).catch(() => {});
      }
    }
    // Recycle Bin se permanent delete: server se bhi delete, warna agli
    // sync par profile wapas aa jati thi.
    const nextRecycleIds = new Set((data.recycle || []).map((r) => r.id));
    for (const old of oldRecycle.values()) {
      if (!nextRecycleIds.has(old.id) && !nextIds.has(old.id) && ownProfile(old)) {
        syncDelete(old).catch(() => {});
      }
    }
  }
  return { ok: true, data };
}

/* ---------------- profiles ---------------- */
function findProfile(idOrProfile) {
  const id = typeof idOrProfile === 'string' ? idOrProfile : (idOrProfile || {}).id;
  return (data.profiles || []).find((p) => p.id === id) || null;
}
/* Developer Mode (all profiles): Chromium stores this in Secure
 * Preferences with an integrity hash, so editing profile files is
 * ignored and a helper extension cannot call the private API.
 * Instead, on launch we briefly open chrome://extensions in a
 * background tab over the DevTools pipe (no network port) and flip
 * Chromium's own toggle, so Chromium persists a valid setting.
 * The pipe stays open but idle for the profile's lifetime; closing
 * it can terminate the browser. */
const devPipes = new Map(); // profileId -> { write, read }
const cookieCache = new Map(); // profileId -> { plain, at } CDP fresh cache
const cookieCacheTimers = new Map();

function ensurePipe(profileId, child) {
  let conn = devPipes.get(profileId);
  if (conn) return conn;
  const write = child.stdio && child.stdio[3];
  const read = child.stdio && child.stdio[4];
  if (!write || !read) return null;
  conn = { write, read, nextId: 1, buffer: '', pending: new Map() };
  conn.send = (method, params, sessionId) => new Promise((res) => {
    const id = conn.nextId++;
    conn.pending.set(id, res);
    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;
    try { write.write(JSON.stringify(msg) + '\0'); }
    catch (_) { conn.pending.delete(id); res(null); }
    setTimeout(() => {
      if (conn.pending.has(id)) { conn.pending.delete(id); res(null); }
    }, 6000);
  });
  read.on('data', (chunk) => {
    conn.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = conn.buffer.indexOf('\0')) >= 0) {
      const raw = conn.buffer.slice(0, idx);
      conn.buffer = conn.buffer.slice(idx + 1);
      if (!raw.trim()) continue;
      let msg = null;
      try { msg = JSON.parse(raw); } catch (_) { continue; }
      if (msg.id && conn.pending.has(msg.id)) {
        conn.pending.get(msg.id)(msg); conn.pending.delete(msg.id);
      }
    }
  });
  read.on('error', () => {});
  write.on('error', () => {});
  devPipes.set(profileId, conn);
  return conn;
}
/* Plain cookies engine ko do, engine apne DPAPI hisaab se encrypt karke
 * laga dega. Values kabhi log nahi hoti. */
async function importPlainCookiesViaPipe(profile, child, plainCookies) {
  const cookies = toCdpCookieParams(plainCookies || []);
  if (!cookies.length) return false;
  const conn = ensurePipe(profile.id, child);
  if (!conn) return false;
  // Engine tayyar honay ka wait (probe), phir chunk batch; batch fail ho
  // to har chunk aik aik karke, pehla chunk bhi — aik kharab cookie
  // poora login inject na rokay (2.2.17 mein pehla batch hi ruk jata tha).
  let ready = false;
  for (let attempt = 0; attempt < 30 && !ready; attempt++) {
    const probe = await conn.send('Storage.getCookies', {});
    if (probe && !probe.error) ready = true;
    else await new Promise((r) => setTimeout(r, 400));
  }
  if (!ready) return false;
  for (let i = 0; i < cookies.length; i += 50) {
    const chunk = cookies.slice(i, i + 50);
    let reply = await conn.send('Storage.setCookies', { cookies: chunk });
    if (!reply || reply.error) reply = await conn.send('Network.setCookies', { cookies: chunk });
    if (!reply || reply.error) {
      for (const c of chunk) await conn.send('Storage.setCookies', { cookies: [c] });
    }
  }
  // Verify: engine se wapas parho, login cookie lagi ho tab hi applied.
  const got = await exportPlainCookiesViaPipe(profile, child);
  const normDomain = (d) => String(d || '').replace(/^\./, '');
  const have = new Set(got.map((c) => normDomain(c.domain) + '|' + c.name));
  const wantedCookies = normalizePlainCookies(plainCookies || []);
  const wanted = wantedCookies.filter((c) => have.has(normDomain(c.domain) + '|' + c.name)).length;
  const loginWanted = wantedCookies.filter((c) => c.name === 'c_user');
  if (loginWanted.length && !loginWanted.some((c) => have.has(normDomain(c.domain) + '|' + c.name))) return false;
  return wanted >= Math.ceil(wantedCookies.length * 0.8);
}
async function navigateViaPipe(profile, child, url) {
  if (!url || url === 'about:blank') return true;
  const conn = ensurePipe(profile.id, child);
  if (!conn) return false;
  try {
    const targets = await conn.send('Target.getTargets', {});
    const list = (targets && targets.result && targets.result.targetInfos) || [];
    const page = list.find((t) => t.type === 'page');
    if (page) {
      const attached = await conn.send('Target.attachToTarget',
        { targetId: page.targetId, flatten: true });
      const sessionId = attached && attached.result && attached.result.sessionId;
      if (sessionId) {
        const nav = await conn.send('Page.navigate', { url }, sessionId);
        if (nav && !nav.error) return true;
      }
    }
    const created = await conn.send('Target.createTarget', { url });
    return Boolean(created && !created.error);
  } catch (_) { return false; }
}
async function exportPlainCookiesViaPipe(profile, child) {
  const conn = ensurePipe(profile.id, child);
  if (!conn) return [];
  let reply = await conn.send('Storage.getCookies', {});
  let list = reply && reply.result && reply.result.cookies;
  if (!Array.isArray(list)) {
    reply = await conn.send('Network.getAllCookies', {});
    list = reply && reply.result && reply.result.cookies;
  }
  return normalizePlainCookies(Array.isArray(list) ? list : []);
}

/* Profile khula rehne par har 15 second CDP se fresh cookies cache karo
 * (raw I-drive tareeqa). Band honay par yahi plain cookies harvest mein
 * save ho kar server jati hain, DPAPI export par munhasir nahi. */
function startCookieCache(profile, child) {
  stopCookieCache(profile.id);
  const tick = async () => {
    if (!running.has(profile.id)) return;
    try {
      const plain = await exportPlainCookiesViaPipe(profile, child);
      const prev = cookieCache.get(profile.id);
      if (plain.length && !(prev && plainHasLoginCookie(prev.plain) && !plainHasLoginCookie(plain))) {
        cookieCache.set(profile.id, { plain, at: Date.now() });
      }
    } catch (_) {}
  };
  const timer = setInterval(tick, 15000);
  if (timer.unref) timer.unref();
  cookieCacheTimers.set(profile.id, timer);
  setTimeout(tick, 5000);
}
function stopCookieCache(profileId) {
  const timer = cookieCacheTimers.get(profileId);
  if (timer) { clearInterval(timer); cookieCacheTimers.delete(profileId); }
}
function applyDeveloperModeViaPipe(profileId, child, want) {
  return new Promise((resolve) => {
    const conn = ensurePipe(profileId, child);
    if (!conn) return resolve(false);
    const send = conn.send;
    const expression = '(() => { let toggle = null;' +
      ' const visit = (root) => { if (!root) return;' +
      ' for (const node of [root, ...root.querySelectorAll("*")]) {' +
      ' if (node.id === "devMode") toggle = node;' +
      ' if (node.shadowRoot) visit(node.shadowRoot); } };' +
      ' visit(document); if (!toggle) return false;' +
      ' if (!!toggle.checked !== ' + (want ? 'true' : 'false') + ') toggle.click();' +
      ' return !!toggle.checked === ' + (want ? 'true' : 'false') + '; })()';
    (async () => {
      const deadline = Date.now() + 12000;
      let targetId = null;
      try {
        await new Promise((r) => setTimeout(r, 1200));
        const created = await send('Target.createTarget',
          { url: 'chrome://extensions/', background: true });
        targetId = created && created.result && created.result.targetId;
        if (!targetId) return resolve(false);
        const attached = await send('Target.attachToTarget',
          { targetId, flatten: true });
        const sessionId = attached && attached.result && attached.result.sessionId;
        if (!sessionId) return resolve(false);
        while (Date.now() < deadline) {
          const reply = await send('Runtime.evaluate',
            { expression, returnByValue: true }, sessionId);
          const value = reply && reply.result && reply.result.result &&
            reply.result.result.value;
          if (value === true) return resolve(true);
          await new Promise((r) => setTimeout(r, 300));
        }
        resolve(false);
      } catch (_) { resolve(false); } finally {
        if (targetId) { try { send('Target.closeTarget', { targetId }); } catch (_) {} }
      }
    })();
  });
}
async function openProfile(idOrProfile, opts) {
  const profile = findProfile(idOrProfile);
  if (!profile) return { ok: false, error: 'Profile not found.' };
  if (running.has(profile.id)) {
    return { ok: true, alreadyRunning: true, running: [...running.keys()] };
  }
  const bypass = Boolean(opts && opts.bypassOpenLimit) || isOwnerAccount(data);
  const limits = planLimits(data);
  if (!bypass && limits.opens >= 0 && (parseInt(todayUsage(data).opens, 10) || 0) >= limits.opens) {
    const msg = `Daily openings limit reached: ${limits.opens} profile openings in this 24-hour window. Limit resets in ${usageResetHoursLeft(data)} hours. Upgrade your plan for more.`;
    toast('Daily openings limit reached', msg, 'warning');
    return { ok: false, code: 'limit', limit: 'opens', used: parseInt(todayUsage(data).opens, 10) || 0, max: limits.opens, error: msg };
  }
  if (!engineInstalled()) {
    toast('Download Engine First', ENGINE_REQUIRED_MSG, 'warning');
    return { ok: false, code: 'engine_required', error: ENGINE_REQUIRED_MSG };
  }
  // Open count yahin barhta hai aur wapas nahi aata (close par bhi nahi).
  const opens = bumpUsage(data, 'opens');
  if (limits.opens > 0 && opens === Math.floor(limits.opens * 0.9)) {
    toast('Openings almost full',
      `${opens} of ${limits.opens} openings used in this 24-hour window. Only ${limits.opens - opens} left.`, 'warning');
  }
  if (isServerUser(data)) {
    const { allowed, resp } = await serverOpenCount(profile);
    if (!allowed && !bypass) {
      const lim = (resp.limits || {}).opens_per_day !== undefined ? resp.limits.opens_per_day : limits.opens;
      const used = (resp.usage || {}).opens_today !== undefined ? resp.usage.opens_today : lim;
      const msg = `Daily openings limit reached: ${used} of ${lim} profile openings in this 24-hour window. Upgrade your plan for more.`;
      toast('Daily openings limit reached', msg, 'warning');
      return { ok: false, code: 'limit', limit: 'opens', used, max: lim, error: msg };
    }
  }
  let plainToImport = [];
  let plainSavedAt = 0;
  if (sessionNeedsRestore(profile)) {
    const restored = restoreProfileSession(profile, syncKey);
    if (restored && restored.plainCookies) {
      plainToImport = restored.plainCookies;
      plainSavedAt = restored.saved_at || 0;
    }
  }
  if (!plainToImport.length) {
    // Marker par bharosa nahi: cookies DB mein persist na hui hon to
    // marker ke bawajood login nahi aata tha. Har open par inject karo,
    // ye idempotent hai aur asal login yahi deta hai.
    const blob = readSessionEnc(profile.id);
    if (blob && blob.has_plain && (parseInt(blob.v, 10) || 0) >= 3) {
      plainToImport = plainCookiesFromBlob(profile, syncKey);
      plainSavedAt = parseInt(blob.saved_at, 10) || 0;
    }
  }
  let launch;
  try {
    launch = await buildLaunch(profile, data);
  } catch (e) {
    return { ok: false, error: 'Profile could not open: ' + e.message };
  }
  const flags = launch.flags.slice();
  if (launch.proxyUsed) {
    // Local forwarder route: upstream login memory mein, browser ko
    // username/password dialog kabhi nahi dikhta (SOCKS5 bhi isi se).
    const forwarder = new LocalProxyForwarder(launch.proxy);
    try {
      await forwarder.listen();
    } catch (e) {
      toast('Proxy could not start', e.message, 'warning');
      return { ok: false, error: 'Proxy could not start: ' + e.message };
    }
    const old = forwarders.get(profile.id);
    if (old) old.stop();
    forwarders.set(profile.id, forwarder);
    flags.push(`--proxy-server=http://127.0.0.1:${forwarder.localPort}`);
  }
  if (launch.extDirs.length) {
    flags.push('--disable-extensions-except=' + launch.extDirs.join(','));
    flags.push('--load-extension=' + launch.extDirs.join(','));
  }
  flags.push('--remote-debugging-pipe');
  let child;
  try {
    // Cookies pehle, page baad mein: start page login se pehle load ho
    // jaye to login page hi dikhta tha. Blank kholo, inject, navigate.
    const spawnUrl = plainToImport.length ? 'about:blank' : launch.startUrl;
    child = spawn(ENGINE_EXE, flags.concat([spawnUrl]), {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, {
        GOOGLE_API_KEY: 'no', GOOGLE_DEFAULT_CLIENT_ID: 'no', GOOGLE_DEFAULT_CLIENT_SECRET: 'no',
      }),
    });
  } catch (e) {
    const f = forwarders.get(profile.id);
    if (f) { f.stop(); forwarders.delete(profile.id); }
    toast('Profile could not open', e.message, 'warning');
    return { ok: false, error: 'Profile could not open: ' + e.message };
  }
  running.set(profile.id, child);
  if (plainToImport.length) {
    // Cookies pehle lagao, phir user facebook kholay to login tayyar ho.
    try {
      const done = await Promise.race([
        importPlainCookiesViaPipe(profile, child, plainToImport),
        new Promise((r) => setTimeout(() => r(false), 20000)),
      ]);
      if (done) markPlainApplied(profile.id, plainSavedAt, syncKey);
    } catch (_) {}
    await navigateViaPipe(profile, child, launch.startUrl).catch(() => false);
  }
  startCookieCache(profile, child);
  applyDeveloperModeViaPipe(profile.id, child, launch.developerMode === true)
    .catch(() => {});
  profile.status = 'Running';
  profile.last_opened = nowStr();
  saveData(data);
  child.on('error', () => onProfileExit(profile.id));
  child.on('exit', () => onProfileExit(profile.id));
  return { ok: true, running: [...running.keys()], data };
}
function onProfileExit(profileId) {
  if (!running.has(profileId)) return;
  running.delete(profileId);
  stopCookieCache(profileId);
  devPipes.delete(profileId);
  const forwarder = forwarders.get(profileId);
  if (forwarder) { forwarder.stop(); forwarders.delete(profileId); }
  const freed = (data.settings || {}).auto_clear_cache !== false ? clearProfileCache(profileId) : 0;
  const profile = (data.profiles || []).find((p) => p.id === profileId);
  let savedAt = null;
  if (profile) {
    profile.status = 'Ready';
    try {
      const cached = cookieCache.get(profileId);
      savedAt = harvestProfileSession(profile, syncKey, cached ? cached.plain : undefined);
    } catch (_) {}
  }
  saveData(data);
  const name = profile ? profile.name : profileId;
  // Simple close: koi cache/cookies/save message nahi. PC space bachana
  // aur profile save karna backend mein chup chaap hota hai.
  if (isServerUser(data) && profile) {
    syncUp([profile]).then((result) => {
      if (!result.ok) {
        toast('Profile could not save',
          'Check your internet connection, then open and close the profile again.', 'warning');
      }
    }).catch(() => {});
  }
  send('profile:closed', { id: profileId, name, freed, running: [...running.keys()] });
}
function focusProfile(idOrProfile) {
  const profile = findProfile(idOrProfile);
  const id = profile ? profile.id : (typeof idOrProfile === 'string' ? idOrProfile : (idOrProfile || {}).id);
  const child = running.get(id);
  if (!child) return { ok: true, focused: false, running: [...running.keys()] };
  if (process.platform !== 'win32') return { ok: true, focused: false, running: [...running.keys()] };
  const script = buildFocusWindowScript(child.pid);
  if (!script) return { ok: true, focused: false, running: [...running.keys()] };
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    spawn('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-EncodedCommand', encoded], { windowsHide: true, stdio: 'ignore' });
  } catch (_) { /* window front na aaye to selection phir bhi ho chuki hai */ }
  return { ok: true, focused: true, running: [...running.keys()] };
}
async function closeProfile(idOrProfile) {
  const profile = findProfile(idOrProfile);
  const id = profile ? profile.id : (typeof idOrProfile === 'string' ? idOrProfile : (idOrProfile || {}).id);
  const child = running.get(id);
  if (!child) {
    if (profile) { profile.status = 'Ready'; saveData(data); }
    return { ok: true, running: [...running.keys()] };
  }
  // Band honay se pehle plain cookies engine se lo taake doosray PC par
  // login aaye; phir harvest + sync, phir graceful band.
  try {
    const plain = await exportPlainCookiesViaPipe(profile || { id }, child);
    if (plain.length) cookieCache.set(id, { plain, at: Date.now() });
    if (plain.length && profile && syncKey) {
      harvestProfileSession(profile, syncKey, plain);
      saveData(data);
      if (isServerUser(data)) syncUp([profile]).catch(() => {});
    }
  } catch (_) {}
  // Graceful pehle (cookies flush hon), 10s baad force.
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' }); } catch (_) {}
  } else {
    try { child.kill('SIGTERM'); } catch (_) {}
  }
  setTimeout(() => {
    if (running.has(id)) {
      if (process.platform === 'win32') {
        try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (_) {}
      } else {
        try { child.kill('SIGKILL'); } catch (_) {}
      }
    }
  }, 10000);
  return { ok: true, closing: true, running: [...running.keys()] };
}


/* ---------------- extension upload ---------------- */
async function uploadExtension(kind) {
  const isZip = kind !== 'folder';
  const result = await dialog.showOpenDialog(win, isZip
    ? { title: 'Upload Extension Zip', properties: ['openFile'],
        filters: [{ name: 'Extension Zip', extensions: ['zip'] }] }
    : { title: 'Upload Extension Folder', properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
  const ext = installExtensionFromPath(result.filePaths[0]); // throws clear error
  data.extensions = Array.isArray(data.extensions) ? data.extensions : [];
  data.extensions.unshift(ext);
  saveData(data);
  toast('Extension uploaded', ext.name + ' v' + ext.version +
    ' is enabled and assigned to all profiles. Use Assign to change that.', 'success');
  return { ok: true, extension: ext, data };
}
function validateManualExtension(payload) {
  const info = validateExtensionFolder(payload && payload.path);
  return { ok: true, ...info };
}
function deleteExtensionFiles(payload) {
  const removed = removeUploadedExtension(payload && payload.path);
  return { ok: true, removed };
}

/* ---------------- team / upgrade / update ---------------- */
async function addTeamMember(payload) {
  const member = payload || {};
  const name = String(member.name || '').trim();
  const email = String(member.email || '').trim().toLowerCase();
  const password = String(member.password || '');
  const role = String(member.role || 'Staff');
  if (!name || !email) return { ok: false, error: 'Please enter the member name and email.' };
  if (isServerUser(data)) {
    if (password.length < 6) {
      return { ok: false, error: 'Please set a password of at least 6 characters. The member will sign in with this email and password.' };
    }
    const { resp } = await serverRequest('POST', '/api/team/members',
      { name, email, password }, data.server.token);
    if (!resp.ok) return { ok: false, error: resp.error || 'Member could not be added.' };
    try { await syncDown(); } catch (_) {}
  }
  data.team = (data.team || []).filter((m) => String(m.email || '').toLowerCase() !== email);
  data.team.push({ name, email, role });
  saveData(data);
  toast('Team member added', `${name} can now sign in with ${email} and the password you set.`, 'team');
  return { ok: true, data };
}
async function submitUpgrade(payload) {
  const body = Object.assign({}, payload || {});
  if (!body.screenshot_b64 && body.screenshot_path) {
    const raw = fs.readFileSync(body.screenshot_path);
    if (raw.length > 2500000) return { ok: false, error: 'Screenshot is too large (max about 2.5 MB). Please attach a smaller image.' };
    const ext = path.extname(body.screenshot_path).toLowerCase();
    body.screenshot_mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.webp': 'image/webp', '.bmp': 'image/bmp' }[ext] || 'image/png';
    body.screenshot_name = path.basename(body.screenshot_path);
    body.screenshot_b64 = raw.toString('base64');
  }
  delete body.screenshot_path;
  const { status, resp } = await serverRequest('POST', '/api/upgrade-request', body,
    isServerUser(data) ? data.server.token : '', 30000);
  if (!resp.ok) return { ok: false, error: resp.error || `Submission failed (${status}). Please try again.` };
  return { ok: true, resp };
}
async function checkUpdate() {
  const result = await checkForUpdate();
  if (result.available) {
    updateInfo = result.info;
    send('update:available', { current: result.current, latest: result.latest, version: result.latest,
      notes: String(result.info.notes || ''), info: result.info });
  }
  return { ok: true, available: result.available, current: result.current, latest: result.latest,
    version: result.latest, info: result.info };
}
function checkUpdateQuiet() {
  checkUpdate().catch(() => {});
}
async function installUpdate(payload) {
  const info = (payload && (payload.info || payload)) || updateInfo || {};
  let installer = null;
  let lastError = null;
  // Slow connection par download adhoora reh sakta hai; ek retry lazmi hai,
  // warna UI "Installing…" par atki rehti thi aur installer chalta hi nahi tha.
  for (let attempt = 0; attempt < 2 && !installer; attempt++) {
    let lastPct = -1;
    try {
      installer = await downloadUpdate(info, (pct) => {
        if (pct !== lastPct) {
          lastPct = pct;
          send('update:progress', { percent: pct });
        }
      });
    } catch (e) { lastError = e; }
  }
  if (!installer) throw lastError || new Error('Update download failed. Please try again.');
  if (!fs.existsSync(installer) || fs.statSync(installer).size < 1024 * 1024) {
    throw new Error('Update download incomplete. Please try again.');
  }
  toast('Update ready', 'Installing the new version. Orbit Browser will reopen.', 'check');
  // NSIS (electron-builder) silent update: /S + --updated + --force-run
  // (purane Inno flags /SILENT waghera NSIS par kaam nahi karte thay).
  // App sirf tab band ho jab installer asal mein start ho jaye; spawn fail
  // ho to error wapas jaye taake button reset ho, "Installing…" na atke.
  await new Promise((resolve, reject) => {
    const child = spawn(installer, ['--updated', '/S', '--force-run'],
      { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  setTimeout(() => app.quit(), 1200);
  return { ok: true, installing: true };
}

/* ---------------- IPC ---------------- */
function wrap(fn) {
  return async (_event, payload) => {
    try { return await fn(payload); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  };
}
function registerIpc() {
  ipcMain.handle('data:get', wrap(async () => {
    todayUsage(data);
    return { ok: true, data, engine: engineStatus(), running: [...running.keys()],
      limits: planLimits(data), owner: isOwnerAccount(data), loggedIn };
  }));
  ipcMain.handle('data:save', wrap(async (payload) => handleDataSave(payload && payload.data ? payload.data : payload)));
  ipcMain.handle('auth:login', wrap(authLogin));
  ipcMain.handle('auth:signup', wrap(authSignup));
  ipcMain.handle('auth:logout', wrap(async () => authLogout()));
  ipcMain.handle('account:changePassword', wrap(changePassword));
  ipcMain.handle('account:refreshPlan', wrap(async () => refreshAccountPlan()));
  ipcMain.handle('engine:status', wrap(async () => engineStatus()));
  ipcMain.handle('sync:status', wrap(async () => ({ ok: true, syncStatus })));
  ipcMain.handle('engine:download', wrap(async () => startEngineDownload()));
  ipcMain.handle('profile:open', wrap(async (payload) => openProfile(
    payload && payload.id !== undefined ? payload.id : payload,
    payload && typeof payload === 'object' ? payload : {})));
  ipcMain.handle('profile:close', wrap(async (payload) => closeProfile(
    payload && payload.id !== undefined ? payload.id : payload)));
  ipcMain.handle('profile:focus', wrap(async (payload) => focusProfile(
    payload && payload.id !== undefined ? payload.id : payload)));
  ipcMain.handle('profile:running', wrap(async () => ({ ok: true, running: [...running.keys()] })));
  ipcMain.handle('proxy:check', wrap(async (payload) => checkProxyConnection(payload || {})));
  ipcMain.handle('extension:uploadZip', wrap(async () => uploadExtension('zip')));
  ipcMain.handle('extension:uploadFolder', wrap(async () => uploadExtension('folder')));
  ipcMain.handle('extension:validatePath', wrap(async (payload) => validateManualExtension(payload || {})));
  ipcMain.handle('extension:removeFiles', wrap(async (payload) => deleteExtensionFiles(payload || {})));
  ipcMain.handle('team:add', wrap(addTeamMember));
  ipcMain.handle('upgrade:submit', wrap(submitUpgrade));
  ipcMain.handle('update:check', wrap(async () => checkUpdate()));
  ipcMain.handle('update:install', wrap(installUpdate));
  ipcMain.handle('app:info', wrap(async () => ({
    ok: true,
    version: APP_VERSION,
    engineVersion: ENGINE_VERSION,
    videoPath: path.join(__dirname, '..', '..', 'assets', 'ad.mp4'),
    signedIn: loggedIn,
    engine: engineStatus(),
  })));
  ipcMain.handle('window:setMode', wrap(async (payload) =>
    setWindowMode(payload === 'main' || (payload && payload.mode === 'main') ? 'main' : 'login')));
}

/* ---------------- app lifecycle ---------------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
    core.ensureDirs();
    if ((data.settings || {}).auto_clear_cache !== false) clearCache();
    registerIpc();
    createWindow();
    setInterval(checkUpdateQuiet, 6 * 60 * 60 * 1000);
  });
  app.on('window-all-closed', () => {
    if ((data.settings || {}).auto_clear_cache !== false) clearCache();
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}
