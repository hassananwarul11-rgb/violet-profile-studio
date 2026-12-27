'use strict';
/* Orbit Browser — renderer UI.
   Talks to the main process only through window.orbit (preload).
   Fresh install: nothing preinstalled — no demo account, no sample profiles,
   no preinstalled extensions, and the engine is downloaded by the app itself.
   Without window.orbit (plain browser preview) the UI still renders, but with
   completely EMPTY data and a clear demo note — never sample content. */

/* ---------------- themes (exact palettes; no theme borrows another's colours) ---------------- */
const THEMES = {
  violet: { name: 'Violet Orbit', vars: { primary:'#7c3aed', primary2:'#e879f9', sidebar:'#22104d', sidebar2:'#2e1666', bg:'#f6f3fc', card:'#ffffff', text:'#16203a', muted:'#77699c', line:'#e7def6', soft:'#f0e8fe', chip:'#f1ebfc', deep:'#4c1d95', 'side-muted':'#c4b5e8' } },
  navy:   { name: 'Navy Classic', vars: { primary:'#1296f0', primary2:'#38bdf8', sidebar:'#222933', sidebar2:'#1a212b', bg:'#f4f7fb', card:'#ffffff', text:'#1f2430', muted:'#64748b', line:'#d7e3f2', soft:'#e8f2fd', chip:'#dbeafe', deep:'#0b5fa5', 'side-muted':'#a9bdd6' } },
  teal:   { name: 'Teal Emerald', vars: { primary:'#0d9488', primary2:'#2dd4bf', sidebar:'#0c2b2e', sidebar2:'#082023', bg:'#f2faf9', card:'#ffffff', text:'#1f2430', muted:'#5f7370', line:'#c9e6e0', soft:'#e0f2f1', chip:'#ccfbf1', deep:'#0f766e', 'side-muted':'#9fc9c2' } },
  orange: { name: 'Orange Dark',  vars: { primary:'#f97316', primary2:'#fbbf24', sidebar:'#1c1917', sidebar2:'#292524', bg:'#faf6f2', card:'#ffffff', text:'#292524', muted:'#78716c', line:'#f0dcc6', soft:'#fff1e6', chip:'#ffedd5', deep:'#c2410c', 'side-muted':'#d6c2b0' } },
  light:  { name: 'Light Clean',  vars: { primary:'#2563eb', primary2:'#60a5fa', sidebar:'#eef2f7', sidebar2:'#e2e8f0', bg:'#f8fafc', card:'#ffffff', text:'#1e293b', muted:'#64748b', line:'#d7e0ec', soft:'#eaf1fe', chip:'#dbeafe', deep:'#1d4ed8', 'side-muted':'#5b6b82' } },
};

const PLANS = [
  { id:'free',     name:'Free',     price:0,  profiles:5,   newPerDay:5,   openingsPerDay:20,   team:1 },
  { id:'starter',  name:'Starter',  price:7,  profiles:50,  newPerDay:20,  openingsPerDay:200,  team:2 },
  { id:'pro',      name:'Pro',      price:15, profiles:200, newPerDay:100, openingsPerDay:1000, team:5 },
  { id:'business', name:'Business', price:29, profiles:500, newPerDay:500, openingsPerDay:5000, team:10 },
  { id:'custom',   name:'Custom',   price:null, profiles:-1, newPerDay:-1, openingsPerDay:-1, team:-1 },
  { id:'enterprise', name:'Enterprise', price:100, profiles:-1, newPerDay:-1, openingsPerDay:-1, team:-1 },
  { id:'professional', name:'Pro', price:15, profiles:200, newPerDay:100, openingsPerDay:1000, team:5 },
];
const DISPLAY_PLANS = PLANS.filter((p) => ['free','starter','pro','business','enterprise'].includes(p.id));
const DURATIONS = [
  { months:1, discount:0 }, { months:3, discount:5 },
  { months:6, discount:10 }, { months:12, discount:20 },
];
const PAY_ADDRESSES = {
  trc20: 'TN6aZTufb47KX22y5M5rHc8nCCKiAsrD5H',
  bep20: '0x6d25016275a77424f1ec05b4d51a49e7370cc388',
};
const UPGRADE_SUCCESS = 'Thank you. Your payment proof has been received and your upgrade request is now pending approval. Please wait while we review it — your selected plan will be activated on this account as soon as it is approved. No further action is needed from you right now.';
const IMPORT_MSG = 'Bulk profile import will be available in a later step.';
const ENGINE_FIRST_MSG = 'Please download the browser engine first. Go to Settings and click Download Engine — after the download finishes you can create and open profiles.';

/* ---------------- API + state ---------------- */
const api = (typeof window !== 'undefined' && window.orbit) ? window.orbit : null;
const isDemo = !api;

function emptyData() {
  return {
    theme: 'violet', user: null, plan: 'free', planExpires: null, customLimits: null,
    profiles: [], groups: ['Default Group'], tags: [], recycle: [],
    proxies: [], extensions: [], team: [],
    settings: { notifications: true, developerMode: false },
    usage: { openingsToday: 0, newToday: 0, usageDate: '' },
    notifications: [],
  };
}
let data = emptyData();
let engine = { installed: false, downloading: false, percent: 0, version: '' };
let appInfo = { version: '', videoPath: '' };
let syncStatus = { total: 0, synced: 0, pending: 0, missing: 0, percent: 100, uploading: false, lastSync: '', state: 'synced' };
let section = 'profiles';
let selected = new Set();
let profileSearch = '', statusFilter = 'all', groupFilter = 'all';
let upgradeState = { planId: 'starter', months: 1, custom: { profiles: 50, openings: 200, team: 2 }, network: 'trc20' };
let updateState = { available: false, version: '', checking: false };
let bulkOpening = false;

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = () => 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
const todayKey = () => new Date().toISOString().slice(0, 10);
/* Fingerprint presets: wahi options jo Create Profile mein pehle se hain. */
const FP_PRESETS = {
  os: ['Windows 11', 'Windows 10', 'macOS', 'Android'],
  screen: ['1920 × 1080', '1600 × 900', '1366 × 768', '1440 × 900', '390 × 844'],
  language: ['Based on IP', 'en-US', 'en-GB', 'ja-JP', 'sq-AL', 'ur-PK', 'fil-PH', 'pt-BR'],
  timezone: ['Auto (from proxy)', 'Asia/Karachi', 'America/New_York', 'Europe/London', 'Asia/Manila'],
};
const fpPick = (arr) => arr[Math.floor(Math.random() * arr.length)];
function randomFingerprint() {
  return { os: fpPick(FP_PRESETS.os), screen: fpPick(FP_PRESETS.screen),
    language: fpPick(FP_PRESETS.language), timezone: fpPick(FP_PRESETS.timezone), seed: uid() };
}
function fpLabel(p) {
  if (!p || !p.fingerprint) return '';
  const f = p.fingerprint;
  const parts = [f.os, f.screen].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Unique fingerprint';
}
let dragSelect = null; let lastClickedIdx = null; // {anchor, rows, moved}
function closeContextMenu() { const m = $('#ctxMenu'); if (m) m.remove(); }


function plan() { return PLANS.find((p) => p.id === data.plan) || PLANS[0]; }
function isUnlimitedPlan() {
  const lim = limits();
  return lim.profiles < 0 && lim.openingsPerDay < 0 && lim.newPerDay < 0;
}
function fmtLimit(v) { return v < 0 ? 'Unlimited' : String(v); }
function planExpiryLabel() {
  if (!data.planExpires) return 'No expiry';
  const d = new Date(data.planExpires);
  if (Number.isNaN(d.getTime())) return 'No expiry';
  return 'Expires ' + d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
function planDisplayName() {
  return isUnlimitedPlan() ? 'Unlimited · ' + planExpiryLabel() : plan().name;
}
let planRefreshAt = 0, planRefreshing = false;
async function refreshPlan(force) {
  if (!api || !api.account || !api.account.refreshPlan || !data.user) return;
  const now = Date.now();
  if (planRefreshing || (!force && now - planRefreshAt < 15000)) return;
  planRefreshing = true;
  try {
    const res = await api.account.refreshPlan();
    if (res && res.ok) {
      planRefreshAt = Date.now();
      const changed = data.plan !== res.plan ||
        data.planExpires !== (res.plan_expires || null) ||
        JSON.stringify(data.customLimits || null) !== JSON.stringify(res.limits || null);
      data.plan = res.plan || data.plan;
      if (res.limits) data.customLimits = res.limits;
      data.planExpires = res.plan_expires || null;
      renderAccount(); renderSidePlan();
      if (changed && ['profiles','account','upgrade','team'].includes(section)) renderSection();
    }
  } catch (e) { /* offline: jo hai wahi dikhao */ }
  planRefreshing = false;
}
function limits() {
  if (data.customLimits) return data.customLimits;
  const p = plan();
  return { profiles: p.profiles, newPerDay: p.newPerDay, openingsPerDay: p.openingsPerDay, team: p.team };
}
function usage() {
  if (!data.usage || data.usage.usageDate !== todayKey()) {
    data.usage = { openingsToday: 0, newToday: 0, usageDate: todayKey() };
  }
  return data.usage;
}

async function save(patch) {
  Object.assign(data, patch || {});
  if (api && api.data && api.data.save) {
    try { await api.data.save(patch || {}); } catch (e) { /* keep UI state */ }
  } else {
    try { localStorage.setItem('orbit-demo-data', JSON.stringify(data)); } catch (e) {}
  }
}
function persistAll() {
  return save({ theme: data.theme, user: data.user, plan: data.plan, customLimits: data.customLimits, profiles: data.profiles,
    groups: data.groups, tags: data.tags, recycle: data.recycle, proxies: data.proxies,
    extensions: data.extensions, team: data.team, settings: data.settings,
    usage: data.usage, notifications: data.notifications });
}
function normalize(raw) {
  const d = Object.assign(emptyData(), raw || {});
  d.settings = Object.assign({ notifications: true, developerMode: false }, d.settings || {});
  d.usage = Object.assign({ openingsToday: 0, newToday: 0, usageDate: '' }, d.usage || {});
  ['profiles','tags','recycle','proxies','extensions','team','notifications'].forEach((k) => { if (!Array.isArray(d[k])) d[k] = []; });
  if (!Array.isArray(d.groups) || !d.groups.length) d.groups = ['Default Group'];
  if (!d.groups.includes('Default Group')) d.groups.unshift('Default Group');
  if (!THEMES[d.theme]) d.theme = 'violet';
  return d;
}

/* ---------------- theme ---------------- */
function applyTheme(id, persist) {
  if (!THEMES[id]) id = 'violet';
  data.theme = id;
  document.documentElement.setAttribute('data-theme', id);
  const vars = THEMES[id].vars;
  Object.keys(vars).forEach((k) => document.documentElement.style.setProperty('--' + k, vars[k]));
  renderThemeMenu();
  if (persist) save({ theme: id });
  if (section === 'settings') renderSection();
}
function themeSwatches(id) {
  const v = THEMES[id].vars;
  return '<span class="theme-swatches"><i style="background:' + v.primary + '"></i><i style="background:' + v.primary2 + '"></i><i style="background:' + v.sidebar + '"></i></span>';
}
function renderThemeMenu() {
  const menu = $('#themeMenu'); if (!menu) return;
  menu.innerHTML = Object.keys(THEMES).map((id) =>
    '<button type="button" class="theme-option' + (data.theme === id ? ' active' : '') + '" data-theme-pick="' + id + '">' +
    themeSwatches(id) + '<span>' + esc(THEMES[id].name) + '</span></button>').join('');
  $$('[data-theme-pick]', menu).forEach((b) => b.addEventListener('click', () => {
    applyTheme(b.getAttribute('data-theme-pick'), true);
    $('#themeMenu').hidden = true;
    toast('Theme changed', THEMES[data.theme].name + ' is now active.');
  }));
}

/* ---------------- toast + notifications ---------------- */
let lastToastKey = '';
let lastToastAt = 0;
function toast(title, body, type, action) {
  const key = String(title) + '|' + String(body || '');
  const now = Date.now();
  if (!action && key === lastToastKey && now - lastToastAt < 3000) return;
  lastToastKey = key; lastToastAt = now;
  const root = $('#toastRoot');
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' toast-' + type : '');
  el.innerHTML = '<strong>' + esc(title) + '</strong>' + (body ? '<span>' + esc(body) + '</span>' : '');
  if (action) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn btn-primary btn-sm'; b.textContent = action.label;
    b.addEventListener('click', () => { action.onClick(); el.remove(); });
    el.appendChild(document.createElement('br')); el.appendChild(b);
  }
  root.appendChild(el);
  el._toastTimer = setTimeout(() => { if (el.parentNode) el.remove(); },
    action ? 14000 : 5200);
  return el;
}
function updateToast(el, title, body, type) {
  if (!el || !el.parentNode) { toast(title, body, type); return; }
  if (el._toastTimer) clearTimeout(el._toastTimer);
  el.className = 'toast' + (type ? ' toast-' + type : '');
  el.innerHTML = '<strong>' + esc(title) + '</strong>' +
    (body ? '<span>' + esc(body) + '</span>' : '');
  lastToastKey = String(title) + '|' + String(body || '');
  lastToastAt = Date.now();
  el._toastTimer = setTimeout(() => { if (el.parentNode) el.remove(); }, 5200);
}
function notify(title, body, action) {
  const item = { id: uid(), title, body, at: new Date().toISOString(), action: action ? action.kind : '' };
  data.notifications.unshift(item);
  data.notifications = data.notifications.slice(0, 30);
  persistAll(); renderNotifications();
  if (data.settings.notifications) toast(title, body, '', action);
}
function renderNotifications() {
  const on = !!data.settings.notifications;
  const state = $('#bellState');
  state.textContent = on ? 'ON' : 'OFF';
  state.classList.toggle('off', !on);
  $('#bellToggle').checked = on;
  $('#bellToggleLabel').textContent = on ? 'Notifications ON' : 'Notifications OFF';
  $('#bellDot').hidden = !(on && data.notifications.length);
  const list = $('#notifList');
  if (!data.notifications.length) {
    list.innerHTML = '<div class="notif-empty">No notifications yet.</div>';
    return;
  }
  list.innerHTML = data.notifications.map((n) =>
    '<div class="notif-item"><strong>' + esc(n.title) + '</strong><span>' + esc(n.body) + '</span>' +
    (n.action === 'download-engine' && !engine.installed
      ? '<br><button type="button" class="btn btn-primary btn-sm" data-notif-download>Download Engine</button>' : '') +
    '</div>').join('');
  $$('[data-notif-download]', list).forEach((b) => b.addEventListener('click', () => {
    $('#bellMenu').hidden = true;
    goToEngineDownload(true);
  }));
}
function setNotifications(on) {
  data.settings.notifications = !!on;
  persistAll(); renderNotifications();
  toast('Notifications ' + (on ? 'ON' : 'OFF'), on ? 'You will see Orbit Browser notifications.' : 'Notifications are muted. The bell shows OFF.');
}

/* ---------------- modal helpers ---------------- */
function openModal(html, wide) {
  const root = $('#modalRoot');
  root.innerHTML = '<div class="modal-back"><div class="modal' + (wide ? ' modal-wide' : '') + '" role="dialog" aria-modal="true">' + html + '</div></div>';
  $('.modal-back', root).addEventListener('mousedown', (e) => { if (e.target === e.currentTarget) closeModal(); });
  return $('.modal', root);
}
function closeModal() { $('#modalRoot').innerHTML = ''; }
function modalHead(title, sub) {
  return '<div class="modal-head"><div><h3>' + esc(title) + '</h3>' + (sub ? '<p>' + esc(sub) + '</p>' : '') +
    '</div><button type="button" class="modal-x" data-close aria-label="Close">✕</button></div>';
}
function bindClose(modal) { $$('[data-close]', modal).forEach((b) => b.addEventListener('click', closeModal)); }
function confirmModal(title, body, confirmLabel, onConfirm) {
  const m = openModal(modalHead(title, body) +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-danger" id="confirmYes">' + esc(confirmLabel) + '</button></div>');
  bindClose(m);
  $('#confirmYes', m).addEventListener('click', () => { closeModal(); onConfirm(); });
}
function fmtDate(v) {
  if (!v) return 'Never opened';
  const d = new Date(v);
  if (isNaN(d)) return String(v);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) + ', ' +
         d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}
function money(n) { return '$' + (Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, ''); }

/* ---------------- auth ---------------- */
let authMode = 'login';
function setAuthMode(mode) {
  authMode = mode;
  $('#tabLogin').classList.toggle('active', mode === 'login');
  $('#tabRegister').classList.toggle('active', mode === 'register');
  $('#nameField').hidden = mode !== 'register';
  $('#authSub').textContent = mode === 'register' ? 'Create your Orbit Browser account' : 'Sign in to your account';
  $('#authSubmit').textContent = mode === 'register' ? 'Create Account' : 'Login';
  $('#authPassword').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
  $('#authError').hidden = true;
}
function showAuth() {
  $('#appView').hidden = true;
  $('#authView').hidden = false;
  $('#authDemoNote').hidden = !isDemo;
  if (api && api.window && api.window.setMode) { try { api.window.setMode('login'); } catch (e) {} }
  setTimeout(() => $('#authEmail').focus(), 60);
}
async function handleAuth(e) {
  e.preventDefault();
  const name = $('#authName').value.trim();
  const email = $('#authEmail').value.trim();
  const pass = $('#authPassword').value;
  const err = $('#authError');
  const fail = (msg) => { err.textContent = msg; err.hidden = false; };
  if (authMode === 'register' && !name) return fail('Please enter your full name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Please enter a valid email address.');
  if (!pass || pass.length < 6) return fail('Password must be at least 6 characters.');
  err.hidden = true;
  const btn = $('#authSubmit');
  btn.disabled = true; btn.textContent = 'Please wait…';
  try {
    let user = null;
    if (api && api.auth) {
      const res = authMode === 'register'
        ? await api.auth.signup(name, email, pass)
        : await api.auth.login(email, pass);
      if (res && res.ok === false) throw new Error(res.error || res.message || 'Sign-in failed. Please try again.');
      user = (res && (res.user || res.account)) || { name: name || email.split('@')[0], email };
      // Fresh data for this account (fresh install = empty, nothing preinstalled).
      if (api.data && api.data.get) data = normalize(await api.data.get());
      if (!data.user) data.user = user;
    } else {
      // Browser preview only: empty data, no demo account, no sample content.
      data = emptyData();
      data.user = { name: name || email.split('@')[0], email };
    }
    await persistAll();
    await enterApp(authMode === 'register');
  } catch (ex) {
    fail(ex && ex.message ? ex.message : 'Sign-in failed. Please try again.');
  } finally {
    btn.disabled = false;
    btn.textContent = authMode === 'register' ? 'Create Account' : 'Login';
  }
}
async function enterApp(justSignedUp) {
  applyTheme(data.theme || 'violet', false);
  $('#authView').hidden = true;
  $('#appView').hidden = false;
  $('#demoPill').hidden = !isDemo;
  if (api && api.window && api.window.setMode) { try { api.window.setMode('app'); } catch (e) {} }
  renderAccount(); renderSidePlan(); renderNotifications();
  section = 'profiles'; renderSection();
  refreshPlan(true);
  await refreshEngine();
  await refreshAppInfo();
  const firstName = (data.user && data.user.name ? data.user.name : 'there').split(' ')[0];
  // 1) Welcome first (with name), 2) then Download Engine if not installed.
  notify('Welcome, ' + firstName + '!', justSignedUp
    ? 'Your Orbit Browser account is ready. You stay signed in on this computer until you log out yourself.'
    : 'Good to see you again. Your profiles and settings are ready.');
  if (!engine.installed) {
    setTimeout(() => {
      notify('Download the browser engine',
        'Orbit Browser does not come with a preinstalled engine. Download it now — it only takes a moment, and then you can create your first profile.',
        { kind: 'download-engine', label: 'Download Engine', onClick: () => goToEngineDownload(true) });
    }, 700);
  }
}
async function logout() {
  if (api && api.auth && api.auth.logout) { try { await api.auth.logout(); } catch (e) {} }
  data.user = null;
  selected.clear();
  await persistAll();
  showAuth();
  toast('Logged out', 'You have been signed out of Orbit Browser.');
}

/* ---------------- engine ---------------- */
async function refreshEngine() {
  if (api && api.engine && api.engine.status) {
    try {
      const s = await api.engine.status();
      if (s) engine = Object.assign(engine, {
        installed: !!(s.installed || s.ready),
        downloading: !!s.downloading,
        percent: typeof s.percent === 'number' ? s.percent : engine.percent,
        version: s.version || engine.version,
      });
    } catch (e) {}
  }
  if (section === 'settings' || section === 'profiles') renderSection();
  renderNotifications();
}
async function refreshAppInfo() {
  if (api && api.app && api.app.info) {
    try { const i = await api.app.info(); if (i) appInfo = Object.assign(appInfo, i); } catch (e) {}
  }
  if (section === 'settings' || section === 'howto') renderSection();
}
function goToEngineDownload(start) {
  section = 'settings'; renderSection();
  if (start && !engine.installed && !engine.downloading) startEngineDownload();
}
async function startEngineDownload() {
  if (engine.installed) { toast('Engine ready', 'The browser engine is already downloaded.'); return; }
  if (engine.downloading) return;
  engine.downloading = true; engine.percent = 0;
  if (section === 'settings') renderSection();
  try {
    if (api && api.engine && api.engine.download) {
      const res = await api.engine.download();
      if (res && res.ok === false) throw new Error(res.error || 'Engine download failed.');
      engine.installed = true; engine.percent = 100;
    } else {
      // Browser preview only: simulate progress so the bar can be checked.
      for (let p = 0; p <= 100; p += 10) {
        engine.percent = p; renderEngineProgress();
        await new Promise((r) => setTimeout(r, 140));
      }
      engine.installed = true;
    }
    toast('Engine downloaded', 'The browser engine is ready. You can now create your first profile.', 'success');
    notify('Engine ready', 'The browser engine has been downloaded. Create your first profile from Browser Profile.');
  } catch (ex) {
    toast('Engine download failed', (ex && ex.message) || 'Please check your internet connection and try again.', 'error');
  } finally {
    engine.downloading = false;
    renderSection(); renderNotifications();
  }
}
function renderEngineProgress() {
  const fill = $('#engineFill'), pct = $('#enginePct'), note = $('#engineNote');
  if (fill) fill.style.width = Math.min(100, engine.percent) + '%';
  if (pct) pct.textContent = Math.round(engine.percent) + '%';
  if (note) note.textContent = engine.installed
    ? 'Engine installed' + (engine.version ? ' (version ' + engine.version + ')' : '') + '. Profiles can be created and opened.'
    : engine.downloading ? 'Downloading the browser engine… please keep Orbit Browser open.'
    : 'The engine is not downloaded yet. Nothing is preinstalled — Orbit Browser downloads its own engine.';
}
function requireEngine() {
  if (engine.installed) return true;
  const m = openModal(modalHead('Download the engine first', ENGINE_FIRST_MSG) +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Later</button>' +
    '<button type="button" class="btn btn-primary" id="engineFirstBtn">Download Engine</button></div>');
  bindClose(m);
  $('#engineFirstBtn', m).addEventListener('click', () => { closeModal(); goToEngineDownload(true); });
  return false;
}

/* ---------------- shell ---------------- */
const SECTION_TITLES = {
  profiles: 'Browser Profile', groups: 'Profile Group', tags: 'Tag Management',
  recycle: 'Recycle Bin', proxies: 'Proxy Resources', extensions: 'Extension Management',
  team: 'Team Management', settings: 'Settings', howto: 'How to Use',
  upgrade: 'Upgrade Plan', account: 'Profile Settings',
};
function renderAccount() {
  const u = data.user || {};
  $('#accountName').textContent = u.name || u.email || 'Account';
  const av = $('#accountAvatar');
  if (u.avatar) av.innerHTML = '<img alt="" src="' + esc(u.avatar) + '">';
  else av.textContent = (u.name || u.email || 'O').trim().charAt(0).toUpperCase();
}
function renderSidePlan() {
  const p = plan(), lim = limits(), unlim = isUnlimitedPlan();
  $('#sidePlan').innerHTML = '<strong>' + esc(unlim ? planDisplayName() : p.name + ' Plan') + '</strong><br>' +
    data.profiles.length + ' / ' + fmtLimit(lim.profiles) + ' profiles<br>' +
    usage().openingsToday + ' / ' + fmtLimit(lim.openingsPerDay) + ' openings today' +
    (unlim ? '' : '<button type="button" class="btn btn-primary btn-sm" id="sideUpgrade">Upgrade Plan</button>');
  const ub = $('#upgradeBtn');
  if (ub) ub.textContent = unlim ? '★ Unlimited Plan' : '★ Upgrade Plan';
  const b = $('#sideUpgrade');
  if (b) b.addEventListener('click', () => { section = 'upgrade'; renderSection(); });
  const rb = $('#recycleBadge');
  rb.hidden = !data.recycle.length;
  rb.textContent = data.recycle.length;
}
function renderSection(keepScroll) {
  if (['profiles','account','upgrade','team'].includes(section)) refreshPlan(false);
  $('#pageTitle').textContent = SECTION_TITLES[section] || 'Orbit Browser';
  $$('#sideNav .side-item, .side-bottom .side-item').forEach((b) =>
    b.classList.toggle('active', b.getAttribute('data-section') === section));
  renderSidePlan();
  const c = $('#content');
  const prevScroll = keepScroll ? c.scrollTop : 0;
  const prevTable = keepScroll ? c.querySelector('.table-scroll') : null;
  const prevTableScroll = prevTable ? prevTable.scrollTop : 0;
  const views = {
    profiles: viewProfiles, groups: viewGroups, tags: viewTags, recycle: viewRecycle,
    proxies: viewProxies, extensions: viewExtensions, team: viewTeam,
    settings: viewSettings, howto: viewHowTo, upgrade: viewUpgrade, account: viewAccount,
  };
  (views[section] || viewProfiles)(c);
  if (keepScroll) {
    c.scrollTop = prevScroll;
    const ts = c.querySelector('.table-scroll');
    if (ts) ts.scrollTop = prevTableScroll;
  } else {
    c.scrollTop = 0;
  }
}
function emptyState(icon, title, body, actionsHtml) {
  return '<div class="empty-state"><div class="empty-ico">' + icon + '</div><h3>' + esc(title) + '</h3><p>' +
    esc(body) + '</p>' + (actionsHtml ? '<div class="empty-actions">' + actionsHtml + '</div>' : '') + '</div>';
}
function meter(label, used, max, note) {
  const unlim = max < 0;
  const pct = unlim ? 100 : (max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0);
  return '<div class="meter"><div class="meter-top"><span>' + esc(label) + '</span><strong>' +
    used + ' / ' + fmtLimit(max) + '</strong></div><div class="meter-bar"><div class="meter-fill' +
    (!unlim && used >= max ? ' full' : '') + '" style="width:' + pct + '%"></div></div>' +
    '<div class="meter-note">' + esc(unlim ? 'Unlimited on your plan' : note) + '</div></div>';
}

/* ---------------- profiles ---------------- */
function filteredProfiles() {
  const q = profileSearch.trim().toLowerCase();
  return data.profiles.filter((p) => {
    if (statusFilter !== 'all' && (p.status || 'closed') !== statusFilter) return false;
    if (groupFilter !== 'all' && (p.group || 'Default Group') !== groupFilter) return false;
    if (q && !((p.name || '') + ' ' + (p.group || '') + ' ' + (p.tag || '')).toLowerCase().includes(q)) return false;
    return true;
  });
}
function viewProfiles(c) {
  const lim = limits(), u = usage();
  let html =
    '<div class="section-head"><div><h3>Browser Profiles</h3><p>Each profile is a separate browser — your accounts stay separate in every profile, and your PC space stays saved.</p></div>' +
    '<div class="head-actions">' +
    '<button type="button" class="btn" id="importBtn">⬆ Import</button>' +
    '<button type="button" class="btn btn-soft" id="quickCreateBtn">⚡ Quick Create</button>' +
    '<button type="button" class="btn btn-primary" id="createProfileBtn">＋ Create Profile</button></div></div>' +
    '<div class="meters">' +
    meter('Profiles', data.profiles.length, lim.profiles, plan().name + ' plan profile limit') +
    meter('Openings today', u.openingsToday, lim.openingsPerDay, 'Resets after 24 hours') +
    meter('New profiles today', u.newToday, lim.newPerDay, 'Resets after 24 hours') +
    '</div>';

  if (!data.profiles.length) {
    html += engine.installed
      ? emptyState('▦', 'No profiles yet', 'Create your first browser profile to get started. Use Create Profile for full control, or Quick Create to make several at once.',
          '<button type="button" class="btn btn-primary" data-empty-create>＋ Create Profile</button>' +
          '<button type="button" class="btn btn-soft" data-empty-quick>⚡ Quick Create</button>')
      : emptyState('⬇', 'No profiles yet — download the engine to create your first profile',
          'Orbit Browser comes with nothing preinstalled. Download the browser engine once, then create your first profile.',
          '<button type="button" class="btn btn-primary" data-empty-engine>Download Engine</button>');
    c.innerHTML = html;
    bindProfileHead(c);
    return;
  }

  const rows = filteredProfiles();
  html +=
    '<div class="toolbar">' +
    '<div class="search-wrap"><span class="search-ico">🔍</span>' +
    '<input id="profileSearch" type="search" placeholder="Search profiles…" value="' + esc(profileSearch) + '"></div>' +
    '<select class="select" id="statusFilter" aria-label="All Status">' +
    '<option value="all"' + (statusFilter === 'all' ? ' selected' : '') + '>All Status</option>' +
    '<option value="open"' + (statusFilter === 'open' ? ' selected' : '') + '>Open</option>' +
    '<option value="closed"' + (statusFilter === 'closed' ? ' selected' : '') + '>Closed</option></select>' +
    '<select class="select" id="groupFilter" aria-label="All Groups">' +
    '<option value="all"' + (groupFilter === 'all' ? ' selected' : '') + '>All Groups</option>' +
    data.groups.map((g) => '<option value="' + esc(g) + '"' + (groupFilter === g ? ' selected' : '') + '>' + esc(g) + '</option>').join('') +
    '</select>' +
    '<button type="button" class="btn btn-sm" id="selectAllBtn">Select All</button>' +
    '<button type="button" class="btn btn-sm" id="clearSelBtn">Clear</button>' +
    '<span class="hint">Drag, Ctrl+click ya Shift+click se select karo, right-click par menu khulega.</span></div>';

  if (!rows.length) {
    html += emptyState('🔍', 'No profiles match', 'No profile matches your search or filters. Try clearing the search or choosing All Status / All Groups.', '');
    c.innerHTML = html; bindProfileHead(c); bindProfileToolbar(c); return;
  }

  const allChecked = rows.every((p) => selected.has(p.id));
  html += '<div class="table-card"><div class="table-scroll"><table><thead><tr>' +
    '<th><label class="big-check"><input type="checkbox" id="checkAll"' + (allChecked ? ' checked' : '') + '><i></i></label></th>' +
    '<th>No</th><th>Group</th><th>Tag</th><th>Profile Name</th><th>Proxy</th><th>Last Opened</th><th>Operation</th>' +
    '</tr></thead><tbody>' +
    rows.map((p, i) => {
      const isOpen = p.status === 'open';
      const tag = data.tags.find((t) => t.name === p.tag);
      const proxyHtml = p.proxy && p.proxy.detail
        ? '<div class="proxy-cell"><span class="switch"><input type="checkbox" data-proxy-toggle="' + p.id + '"' +
          (p.proxy.enabled ? ' checked' : '') + '><span class="switch-track"></span></span>' +
          '<span class="proxy-state ' + (p.proxy.enabled ? 'on' : 'off') + '">' + (p.proxy.enabled ? 'ON' : 'OFF') + '</span></div>'
        : '<button type="button" class="btn btn-soft btn-sm" data-set-proxy="' + p.id + '">Set Proxy</button>';
      return '<tr data-row="' + p.id + '"' + (selected.has(p.id) ? ' class="selected"' : '') + '>' +
        '<td><label class="big-check"><input type="checkbox" data-check="' + p.id + '"' + (selected.has(p.id) ? ' checked' : '') + '><i></i></label></td>' +
        '<td>' + (i + 1) + '</td>' +
        '<td><span class="chip">' + esc(p.group || 'Default Group') + '</span></td>' +
        '<td>' + (p.tag ? '<span class="chip">' + (tag ? '<span class="dot" style="background:' + esc(tag.color || '#7c3aed') + '"></span>' : '') + esc(p.tag) + '</span>' : '<span class="hint">—</span>') + '</td>' +
        '<td><div class="td-name">' + esc(p.name) + '</div><div class="td-sub">' + esc(p.device || 'PC') +
          ' · <span class="' + (isOpen ? 'badge-open' : 'badge-closed') + '">' + (isOpen ? '● Open' : '○ Closed') + '</span>' +
          (p.fingerprint ? ' <span class="fp-chip" title="Fingerprint: ' + esc(fpLabel(p)) + '">🛡 ' + esc(fpLabel(p)) + '</span>' : '') +
          '</div></td>' +
        '<td>' + proxyHtml + '</td>' +
        '<td class="td-date">' + esc(fmtDate(p.lastOpened)) + '</td>' +
        '<td class="td-ops">' +
          (isOpen
            ? '<button type="button" class="btn btn-close btn-sm" data-close-profile="' + p.id + '">Close</button>'
            : '<button type="button" class="btn btn-open btn-sm" data-open-profile="' + p.id + '">Open</button>') +
          '<button type="button" class="btn btn-sm" data-profile-settings="' + p.id + '">Settings</button>' +
          '<button type="button" class="btn btn-danger btn-sm" data-delete-profile="' + p.id + '">Delete</button>' +
        '</td></tr>';
    }).join('') +
    '</tbody></table></div>' +
    '<div class="table-footer"><span class="selected-count" id="selectedCount">' + selected.size + ' selected</span>' +
    '<div class="footer-actions"><span class="bulk-note">Bulk open starts profiles one by one with a 10-second gap.</span>' +
    '<button type="button" class="btn" id="bulkProxyBtn"' + (selected.size ? '' : ' disabled') + '>Set Proxy</button>' +
    '<button type="button" class="btn" id="bulkFpBtn"' + (selected.size ? '' : ' disabled') + '>Random Fingerprint</button>' +
    '<button type="button" class="btn btn-primary" id="openSelectedBtn"' + (selected.size && !bulkOpening ? '' : ' disabled') + '>' +
    (bulkOpening ? 'Opening…' : 'Open Selected (' + selected.size + ')') + '</button></div></div></div>';

  c.innerHTML = html;
  bindProfileHead(c); bindProfileToolbar(c);

  $('#checkAll', c).addEventListener('change', (e) => {
    rows.forEach((p) => e.target.checked ? selected.add(p.id) : selected.delete(p.id));
    renderSection(true);
  });
  const rowEls = $$('[data-row]', c);
  const paintSelection = () => {
    rowEls.forEach((tr) => {
      const id = tr.getAttribute('data-row');
      tr.classList.toggle('selected', selected.has(id));
      const cb = tr.querySelector('[data-check]');
      if (cb) cb.checked = selected.has(id);
    });
    const sc = $('#selectedCount', c);
    if (sc) sc.textContent = selected.size + ' selected';
  };
  rowEls.forEach((tr, idx) => {
    tr.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.target.closest('button,input,label,select,a')) return;
      dragSelect = { anchor: idx, moved: false, base: new Set(selected) };
      e.preventDefault();
    });
    tr.addEventListener('mouseenter', () => {
      if (!dragSelect) return;
      if (idx !== dragSelect.anchor) dragSelect.moved = true;
      if (!dragSelect.moved) return;
      const lo = Math.min(dragSelect.anchor, idx), hi = Math.max(dragSelect.anchor, idx);
      selected = new Set(dragSelect.base);
      for (let i = lo; i <= hi; i++) selected.add(rows[i].id);
      paintSelection();
    });
    tr.addEventListener('click', (e) => {
      if (e.target.closest('button,input,label,select,a')) return;
      if (tr.dataset.dragged) { delete tr.dataset.dragged; return; }
      const id = tr.getAttribute('data-row');
      if (e.shiftKey && lastClickedIdx !== null) {
        const lo = Math.min(lastClickedIdx, idx), hi = Math.max(lastClickedIdx, idx);
        for (let i = lo; i <= hi; i++) selected.add(rows[i].id);
      } else {
        // plain click aur Ctrl+click dono toggle karte hain, beech wali selection rehti hai
        selected.has(id) ? selected.delete(id) : selected.add(id);
      }
      lastClickedIdx = idx;
      renderSection(true);
      // Pehle se open profile select ho to us ki browser window front aaye;
      // band profile par sirf selection, profile khud nahi khulti.
      const clicked = data.profiles.find((x) => x.id === id);
      if (clicked && clicked.status === 'open' && api && api.profile && api.profile.focus) {
        api.profile.focus(id).catch(() => {});
      }
    });
    tr.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const id = tr.getAttribute('data-row');
      if (!selected.has(id)) { selected = new Set([id]); paintSelection(); }
      showProfileContextMenu(e.clientX, e.clientY, rows);
    });
  });
  document.addEventListener('mouseup', () => {
    if (!dragSelect) return;
    const wasDrag = dragSelect.moved;
    dragSelect = null;
    if (wasDrag) {
      rowEls.forEach((tr) => { tr.dataset.dragged = '1'; });
      renderSection(true);
    }
  }, { once: true });
  $$('[data-check]', c).forEach((cb) => cb.addEventListener('change', () => {
    cb.checked ? selected.add(cb.getAttribute('data-check')) : selected.delete(cb.getAttribute('data-check'));
    renderSection(true);
  }));
  $$('[data-open-profile]', c).forEach((b) => b.addEventListener('click', () => openProfile(b.getAttribute('data-open-profile'))));
  $$('[data-close-profile]', c).forEach((b) => b.addEventListener('click', () => closeProfile(b.getAttribute('data-close-profile'))));
  $$('[data-profile-settings]', c).forEach((b) => b.addEventListener('click', () => profileSettingsModal(b.getAttribute('data-profile-settings'))));
  $$('[data-delete-profile]', c).forEach((b) => b.addEventListener('click', () => deleteProfile(b.getAttribute('data-delete-profile'))));
  $$('[data-set-proxy]', c).forEach((b) => b.addEventListener('click', () => setProxyModal(b.getAttribute('data-set-proxy'))));
  $$('[data-proxy-toggle]', c).forEach((t) => t.addEventListener('change', () => {
    const p = data.profiles.find((x) => x.id === t.getAttribute('data-proxy-toggle'));
    if (p && p.proxy) { p.proxy.enabled = t.checked; persistAll(); renderSection();
      toast('Proxy ' + (t.checked ? 'ON' : 'OFF'), p.name + ' will ' + (t.checked ? 'use its proxy' : 'connect without a proxy') + ' next time it opens.'); }
  }));
  const saBtn = $('#selectAllBtn', c);
  if (saBtn) saBtn.addEventListener('click', () => { rows.forEach((p) => selected.add(p.id)); renderSection(true); });
  const csBtn = $('#clearSelBtn', c);
  if (csBtn) csBtn.addEventListener('click', () => { selected.clear(); renderSection(true); });
  const bulkBtn = $('#openSelectedBtn', c);
  if (bulkBtn) bulkBtn.addEventListener('click', openSelected);
  const bpBtn = $('#bulkProxyBtn', c);
  if (bpBtn) bpBtn.addEventListener('click', () => setProxyModal(Array.from(selected)));
  const bfBtn = $('#bulkFpBtn', c);
  if (bfBtn) bfBtn.addEventListener('click', () => randomFingerprintSelected());
}
function bindProfileHead(c) {
  const on = (sel, fn) => { const el = $(sel, c); if (el) el.addEventListener('click', fn); };
  on('#createProfileBtn', () => { if (requireEngine()) createProfileModal(); });
  on('#quickCreateBtn', () => { if (requireEngine()) quickCreateModal(); });
  on('#importBtn', () => toast('Import', IMPORT_MSG));
  on('[data-empty-create]', () => { if (requireEngine()) createProfileModal(); });
  on('[data-empty-quick]', () => { if (requireEngine()) quickCreateModal(); });
  on('[data-empty-engine]', () => goToEngineDownload(true));
}
function bindProfileToolbar(c) {
  const s = $('#profileSearch', c);
  if (s) s.addEventListener('input', () => {
    profileSearch = s.value;
    const pos = s.selectionStart;
    renderSection();
    const again = $('#profileSearch');
    if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch (e) {} }
  });
  const sf = $('#statusFilter', c);
  if (sf) sf.addEventListener('change', () => { statusFilter = sf.value; renderSection(); });
  const gf = $('#groupFilter', c);
  if (gf) gf.addEventListener('change', () => { groupFilter = gf.value; renderSection(); });
}
function applyRunningIds(ids) {
  if (!Array.isArray(ids)) return;
  const set = new Set(ids);
  data.profiles.forEach((p) => { p.status = set.has(p.id) ? 'open' : 'closed'; });
}
async function openProfile(id, silent) {
  if (!requireEngine()) return false;
  const p = data.profiles.find((x) => x.id === id);
  if (!p || p.status === 'open') return false;
  const lim = limits(), u = usage();
  if (lim.openingsPerDay >= 0 && u.openingsToday >= lim.openingsPerDay) {
    toast('Daily openings limit reached', 'Your ' + plan().name + ' plan allows ' + lim.openingsPerDay +
      ' openings per day. The limit resets after 24 hours, or upgrade your plan for more.', 'error');
    section = 'upgrade'; renderSection();
    return false;
  }
  const openingToast = silent ? null :
    toast('Opening ' + p.name + '…', 'Please wait a moment.');
  try {
    if (api && api.profile && api.profile.open) {
      const res = await api.profile.open(id);
      if (res && res.ok === false) throw new Error(res.error || 'Could not open this profile.');
      if (res && res.running) applyRunningIds(res.running);
    }
    p.status = 'open'; p.lastOpened = new Date().toISOString();
    u.openingsToday += 1;
    await persistAll(); renderSection();
    if (!silent) updateToast(openingToast, p.name + ' is open',
      'You can start using it now.', 'success');
    return true;
  } catch (ex) {
    if (openingToast && openingToast.parentNode) openingToast.remove();
    toast('Could not open profile', (ex && ex.message) || 'Please try again.', 'error');
    return false;
  }
}
async function closeProfile(id) {
  const p = data.profiles.find((x) => x.id === id);
  if (!p) return;
  try {
    if (api && api.profile && api.profile.close) {
      const res = await api.profile.close(id);
      // Window asal mein band honay tak profile running rehti hai; Close
      // button profile:closed event par Open banta hai, pehle nahi.
      if (res && res.running) applyRunningIds(res.running);
      else p.status = 'closed';
    } else p.status = 'closed';
  } catch (e) { p.status = 'closed'; }
  await persistAll(); renderSection();
}
async function openSelected() {
  if (!requireEngine()) return;
  const ids = data.profiles.filter((p) => selected.has(p.id) && p.status !== 'open').map((p) => p.id);
  if (!ids.length) { toast('Nothing to open', 'Select at least one closed profile first.'); return; }
  bulkOpening = true; renderSection();
  toast('Opening ' + ids.length + ' profile' + (ids.length > 1 ? 's' : ''),
    'Profiles open one by one with a 10-second gap between each, so the computer stays smooth.');
  for (let i = 0; i < ids.length; i++) {
    const ok = await openProfile(ids[i], true);
    if (!ok) break;
    if (i < ids.length - 1) await new Promise((r) => setTimeout(r, 10000));
  }
  bulkOpening = false; renderSection();
}
async function openIds(ids) {
  if (!requireEngine()) return;
  const closed = ids.filter((id) => { const p = data.profiles.find((x) => x.id === id); return p && p.status !== 'open'; });
  if (!closed.length) { toast('Nothing to open', 'Select at least one closed profile first.'); return; }
  bulkOpening = true; renderSection();
  toast('Opening ' + closed.length + ' profile' + (closed.length > 1 ? 's' : ''),
    'Profiles open one by one with a 10-second gap between each, so the computer stays smooth.');
  for (let i = 0; i < closed.length; i++) {
    const ok = await openProfile(closed[i], true);
    if (!ok) break;
    if (i < closed.length - 1) await new Promise((r) => setTimeout(r, 10000));
  }
  bulkOpening = false; renderSection();
}
function randomFingerprintSelected() {
  const targets = data.profiles.filter((p) => selected.has(p.id));
  if (!targets.length) { toast('Nothing selected', 'Select profiles first, then apply random fingerprints.'); return; }
  confirmModal('Random fingerprints?', 'A random fingerprint preset will be assigned to ' + targets.length +
    ' selected profile(s). Each profile line will show its fingerprint. Open profiles use the new fingerprint next time they open.',
    'Apply Random', async () => {
      targets.forEach((p) => { p.fingerprint = randomFingerprint(); });
      await persistAll(); renderSection();
      toast('Fingerprints assigned', targets.length + ' profile(s) now have random fingerprints.', 'success');
    });
}
function showProfileContextMenu(x, y, rows) {
  closeContextMenu();
  const selRows = rows.map((p, i) => ({ p, n: i + 1 })).filter((r) => selected.has(r.p.id));
  const nums = selRows.map((r) => r.n).join(', ');
  const m = document.createElement('div');
  m.id = 'ctxMenu'; m.className = 'ctx-menu';
  m.innerHTML =
    '<div class="ctx-head">' + selected.size + ' selected' + (nums ? ' · No ' + esc(nums) : '') + '</div>' +
    '<button type="button" class="ctx-item" data-ctx="open-selected">▶ Open Selected (' + selected.size + ')</button>' +
    '<button type="button" class="ctx-item" data-ctx="open-all">▶▶ Open All Profiles (' + rows.length + ')</button>' +
    '<button type="button" class="ctx-item" data-ctx="proxy">⇄ Set Proxy on Selected</button>' +
    '<button type="button" class="ctx-item" data-ctx="fingerprint">🛡 Random Fingerprint on Selected</button>' +
    '<div class="dropdown-sep"></div>' +
    '<button type="button" class="ctx-item" data-ctx="select-all">☑ Select All</button>' +
    '<button type="button" class="ctx-item" data-ctx="clear">☐ Clear Selection</button>';
  document.body.appendChild(m);
  const w = 280, hgt = m.offsetHeight || 260;
  m.style.left = Math.min(x, window.innerWidth - w - 10) + 'px';
  m.style.top = Math.min(y, window.innerHeight - hgt - 10) + 'px';
  $$('[data-ctx]', m).forEach((b) => b.addEventListener('click', () => {
    const act = b.getAttribute('data-ctx');
    closeContextMenu();
    if (act === 'open-selected') openIds(Array.from(selected));
    else if (act === 'open-all') { selected = new Set(rows.map((p) => p.id)); openIds(Array.from(selected)); }
    else if (act === 'proxy') setProxyModal(Array.from(selected));
    else if (act === 'fingerprint') randomFingerprintSelected();
    else if (act === 'select-all') { rows.forEach((p) => selected.add(p.id)); renderSection(true); }
    else if (act === 'clear') { selected.clear(); renderSection(true); }
  }));
  setTimeout(() => {
    document.addEventListener('mousedown', function off(e) {
      if (!m.contains(e.target)) { closeContextMenu(); document.removeEventListener('mousedown', off); }
    });
  }, 0);
}
function deleteProfile(id) {
  const p = data.profiles.find((x) => x.id === id);
  if (!p) return;
  confirmModal('Delete profile?', '"' + p.name + '" will move to the Recycle Bin. You can restore it from there.', 'Delete', async () => {
    data.profiles = data.profiles.filter((x) => x.id !== id);
    selected.delete(id);
    data.recycle = data.recycle.filter((x) => x.id !== id);
    data.recycle.unshift(Object.assign({}, p, { status: 'closed', deletedAt: new Date().toISOString() }));
    await persistAll(); renderSection();
    toast('Profile deleted', p.name + ' was moved to the Recycle Bin.');
  });
}
function canCreate(count) {
  const lim = limits(), u = usage();
  if (lim.profiles >= 0 && data.profiles.length + count > lim.profiles) {
    toast('Profile limit reached', 'Your ' + plan().name + ' plan allows ' + lim.profiles +
      ' profiles. Upgrade your plan to create more.', 'error');
    return false;
  }
  if (lim.newPerDay >= 0 && u.newToday + count > lim.newPerDay) {
    toast('Daily new-profile limit reached', 'Your ' + plan().name + ' plan allows ' + lim.newPerDay +
      ' new profiles per day. The limit resets after 24 hours, or upgrade your plan.', 'error');
    return false;
  }
  return true;
}
function addProfiles(list) {
  data.profiles.push.apply(data.profiles, list);
  usage().newToday += list.length;
  return persistAll();
}
function groupOptions(selectedGroup, includeNew) {
  return data.groups.map((g) => '<option value="' + esc(g) + '"' + (g === selectedGroup ? ' selected' : '') + '>' + esc(g) + '</option>').join('') +
    (includeNew ? '<option value="__new__">＋ Create new group…</option>' : '');
}
function tagOptions(selectedTag) {
  return '<option value="">No tag</option>' + data.tags.map((t) =>
    '<option value="' + esc(t.name) + '"' + (t.name === selectedTag ? ' selected' : '') + '>' + esc(t.name) + '</option>').join('');
}

/* ---------------- create profile (3 steps) ---------------- */
function createProfileModal() {
  const draft = {
    name: 'Profile ' + (data.profiles.length + 1), group: 'Default Group', tag: '', device: 'PC',
    fingerprint: true, os: 'Windows 11', screen: '1920 × 1080', language: 'Based on IP', timezone: 'Auto (from proxy)',
    proxyMode: 'none', proxyId: '', proxyType: 'HTTP', proxyHost: '', proxyPort: '', proxyUser: '', proxyPass: '',
  };
  let step = 1;
  const m = openModal('', true);
  function draw() {
    const stepsHtml = '<div class="steps">' +
      ['Profile', 'Fingerprint', 'Proxy'].map((label, i) =>
        '<div class="step' + (step === i + 1 ? ' active' : step > i + 1 ? ' done' : '') + '">' +
        '<span class="step-num">' + (step > i + 1 ? '✓' : i + 1) + '</span>' + label + '</div>').join('') + '</div>';
    let body = '';
    if (step === 1) {
      body =
        '<label class="field"><span>Profile name</span><input id="cpName" value="' + esc(draft.name) + '" placeholder="e.g. Shop Account 1"></label>' +
        '<div class="form-grid">' +
        '<label class="field"><span>Group</span><select id="cpGroup">' + groupOptions(draft.group, true) + '</select></label>' +
        '<label class="field"><span>Tag</span><select id="cpTag">' + tagOptions(draft.tag) + '</select></label></div>' +
        '<label class="field" id="cpNewGroupWrap" hidden><span>New group name</span><input id="cpNewGroup" placeholder="Group name"></label>' +
        '<div class="field"><span>Device type</span><div class="radio-cards">' +
        '<div class="radio-card' + (draft.device === 'PC' ? ' active' : '') + '" data-device="PC"><strong>🖥 PC</strong><span>Desktop browser window</span></div>' +
        '<div class="radio-card' + (draft.device === 'Mobile' ? ' active' : '') + '" data-device="Mobile"><strong>📱 Mobile</strong><span>Mobile browser window</span></div>' +
        '</div></div>';
    } else if (step === 2) {
      body =
        '<div class="field"><span>Fingerprint</span><div class="radio-cards">' +
        '<div class="radio-card' + (draft.fingerprint ? ' active' : '') + '" data-fp="1"><strong>With Fingerprint</strong><span>This profile keeps its own identity (recommended)</span></div>' +
        '<div class="radio-card' + (!draft.fingerprint ? ' active' : '') + '" data-fp="0"><strong>Without Fingerprint</strong><span>Use the standard browser fingerprint</span></div>' +
        '</div></div>' +
        (draft.fingerprint ?
          '<div class="form-grid">' +
          '<label class="field"><span>Operating system</span><select id="cpOs">' +
            ['Windows 11', 'Windows 10', 'macOS', 'Android'].map((o) => '<option' + (o === draft.os ? ' selected' : '') + '>' + o + '</option>').join('') + '</select></label>' +
          '<label class="field"><span>Screen resolution</span><select id="cpScreen">' +
            ['1920 × 1080', '1600 × 900', '1366 × 768', '1440 × 900', '390 × 844'].map((o) => '<option' + (o === draft.screen ? ' selected' : '') + '>' + o + '</option>').join('') + '</select></label>' +
          '<label class="field"><span>Language</span><select id="cpLang">' +
            ['Based on IP', 'en-US', 'en-GB', 'ja-JP', 'sq-AL', 'ur-PK', 'fil-PH', 'pt-BR'].map((o) => '<option' + (o === draft.language ? ' selected' : '') + '>' + o + '</option>').join('') + '</select></label>' +
          '<label class="field"><span>Timezone</span><select id="cpTz">' +
            ['Auto (from proxy)', 'Asia/Karachi', 'America/New_York', 'Europe/London', 'Asia/Manila'].map((o) => '<option' + (o === draft.timezone ? ' selected' : '') + '>' + o + '</option>').join('') + '</select></label>' +
          '</div><p class="hint">This profile keeps its own identity, the same every time it opens.</p>'
          : '<p class="hint">This profile will open with the standard browser fingerprint.</p>');
    } else {
      body =
        '<div class="field"><span>Proxy</span><div class="radio-cards">' +
        '<div class="radio-card' + (draft.proxyMode === 'none' ? ' active' : '') + '" data-proxy-mode="none"><strong>No Proxy</strong><span>Use your normal connection</span></div>' +
        '<div class="radio-card' + (draft.proxyMode === 'existing' ? ' active' : '') + '" data-proxy-mode="existing"><strong>Saved Proxy</strong><span>Pick from Proxy Resources</span></div>' +
        '<div class="radio-card' + (draft.proxyMode === 'new' ? ' active' : '') + '" data-proxy-mode="new"><strong>New Proxy</strong><span>Saved to Proxy Resources automatically</span></div>' +
        '</div></div>' +
        (draft.proxyMode === 'existing'
          ? (data.proxies.length
              ? '<label class="field"><span>Choose proxy</span><select id="cpProxyId">' +
                data.proxies.map((x) => '<option value="' + x.id + '"' + (x.id === draft.proxyId ? ' selected' : '') + '>' + esc(x.name) + ' — ' + esc(maskProxy(x.detail)) + '</option>').join('') + '</select></label>'
              : '<p class="hint">No saved proxies yet. Choose “New Proxy” to add one — it will be saved to Proxy Resources automatically.</p>')
          : draft.proxyMode === 'new'
          ? '<div class="form-grid">' +
            '<label class="field"><span>Type</span><select id="cpProxyType">' +
              ['HTTP', 'HTTPS', 'SOCKS5'].map((o) => '<option' + (o === draft.proxyType ? ' selected' : '') + '>' + o + '</option>').join('') + '</select></label>' +
            '<label class="field"><span>Host / IP</span><input id="cpProxyHost" value="' + esc(draft.proxyHost) + '" placeholder="proxy.example.com"></label>' +
            '<label class="field"><span>Port</span><input id="cpProxyPort" value="' + esc(draft.proxyPort) + '" placeholder="8080" inputmode="numeric"></label>' +
            '<label class="field"><span>Username (optional)</span><input id="cpProxyUser" value="' + esc(draft.proxyUser) + '"></label>' +
            '<label class="field"><span>Password (optional)</span><input id="cpProxyPass" type="password" value="' + esc(draft.proxyPass) + '"></label>' +
            '</div>'
          : '<p class="hint">You can add a proxy later from the profile list with the Set Proxy button.</p>');
    }
    m.innerHTML = modalHead('Create Profile', 'Step ' + step + ' of 3') + stepsHtml + body +
      '<p class="form-error" id="cpError" hidden></p>' +
      '<div class="modal-foot">' +
      (step > 1 ? '<button type="button" class="btn" id="cpBack">← Back</button>' : '<button type="button" class="btn" data-close>Cancel</button>') +
      (step < 3 ? '<button type="button" class="btn btn-primary" id="cpNext">Next →</button>'
                : '<button type="button" class="btn btn-primary" id="cpCreate">Create Profile</button>') +
      '</div>';
    bindClose(m);
    const err = (msg) => { const e = $('#cpError', m); e.textContent = msg; e.hidden = false; };
    const readStep = () => {
      if (step === 1) {
        draft.name = $('#cpName', m).value.trim();
        const g = $('#cpGroup', m).value;
        draft.group = g === '__new__' ? ($('#cpNewGroup', m).value.trim() || 'Default Group') : g;
        draft.newGroup = g === '__new__' ? draft.group : '';
        draft.tag = $('#cpTag', m).value;
      } else if (step === 2 && draft.fingerprint) {
        draft.os = $('#cpOs', m).value; draft.screen = $('#cpScreen', m).value;
        draft.language = $('#cpLang', m).value; draft.timezone = $('#cpTz', m).value;
      } else if (step === 3) {
        if (draft.proxyMode === 'existing') { const s = $('#cpProxyId', m); draft.proxyId = s ? s.value : ''; }
        if (draft.proxyMode === 'new') {
          draft.proxyType = $('#cpProxyType', m).value; draft.proxyHost = $('#cpProxyHost', m).value.trim();
          draft.proxyPort = $('#cpProxyPort', m).value.trim(); draft.proxyUser = $('#cpProxyUser', m).value.trim();
          draft.proxyPass = $('#cpProxyPass', m).value;
        }
      }
    };
    $$('[data-device]', m).forEach((el) => el.addEventListener('click', () => { readStep(); draft.device = el.getAttribute('data-device'); draw(); }));
    $$('[data-fp]', m).forEach((el) => el.addEventListener('click', () => { draft.fingerprint = el.getAttribute('data-fp') === '1'; draw(); }));
    $$('[data-proxy-mode]', m).forEach((el) => el.addEventListener('click', () => { readStep(); draft.proxyMode = el.getAttribute('data-proxy-mode'); draw(); }));
    const groupSel = $('#cpGroup', m);
    if (groupSel) groupSel.addEventListener('change', () => { $('#cpNewGroupWrap', m).hidden = groupSel.value !== '__new__'; });
    const back = $('#cpBack', m);
    if (back) back.addEventListener('click', () => { readStep(); step -= 1; draw(); });
    const next = $('#cpNext', m);
    if (next) next.addEventListener('click', () => {
      readStep();
      if (step === 1 && !draft.name) return err('Please enter a profile name.');
      step += 1; draw();
    });
    const create = $('#cpCreate', m);
    if (create) create.addEventListener('click', async () => {
      readStep();
      if (!draft.name) { step = 1; draw(); return; }
      if (!canCreate(1)) return;
      let proxy = null;
      if (draft.proxyMode === 'existing' && draft.proxyId) {
        const saved = data.proxies.find((x) => x.id === draft.proxyId);
        if (saved) proxy = { enabled: true, detail: saved.detail, proxyId: saved.id };
      } else if (draft.proxyMode === 'new') {
        if (!draft.proxyHost || !draft.proxyPort) return err('Please enter the proxy host and port, or choose No Proxy.');
        const detail = buildProxyDetail(draft.proxyType, draft.proxyHost, draft.proxyPort, draft.proxyUser, draft.proxyPass);
        const saved = { id: uid(), name: draft.proxyHost + ':' + draft.proxyPort, type: draft.proxyType, detail };
        data.proxies.unshift(saved); // auto-saved to Proxy Resources
        proxy = { enabled: true, detail, proxyId: saved.id };
      }
      if (draft.newGroup && !data.groups.includes(draft.newGroup)) data.groups.push(draft.newGroup);
      await addProfiles([{
        id: uid(), name: draft.name, group: draft.group, tag: draft.tag, device: draft.device,
        fingerprint: draft.fingerprint ? { os: draft.os, screen: draft.screen, language: draft.language, timezone: draft.timezone, seed: uid() } : null,
        proxy, status: 'closed', lastOpened: null, createdAt: new Date().toISOString(),
      }]);
      closeModal(); renderSection();
      toast('Profile created', draft.name + ' is ready. Click Open to start it.', 'success');
    });
  }
  draw();
}
function buildProxyDetail(type, host, port, user, pass) {
  const auth = user ? encodeURIComponent(user) + (pass ? ':' + encodeURIComponent(pass) : '') + '@' : '';
  return type.toLowerCase() + '://' + auth + host + ':' + port;
}

/* ---------------- quick create ---------------- */
function quickCreateModal() {
  const m = openModal(modalHead('Quick Create', 'Create several profiles at once with the same settings.') +
    '<div class="form-grid">' +
    '<label class="field"><span>Quantity</span><input id="qcQty" type="number" min="1" max="500" value="5"></label>' +
    '<label class="field"><span>Name prefix</span><input id="qcPrefix" value="Profile"></label>' +
    '<label class="field"><span>Group</span><select id="qcGroup">' + groupOptions('Default Group', true) + '</select></label>' +
    '</div>' +
    '<label class="field" id="qcNewGroupWrap" hidden><span>New group name</span><input id="qcNewGroup" placeholder="Group name"></label>' +
    '<div class="field"><span>Device type</span><div class="radio-cards">' +
    '<div class="radio-card active" data-qc-device="PC"><strong>🖥 PC</strong><span>Desktop profiles</span></div>' +
    '<div class="radio-card" data-qc-device="Mobile"><strong>📱 Mobile</strong><span>Mobile profiles</span></div></div></div>' +
    '<div class="field"><span>Fingerprint</span><div class="radio-cards">' +
    '<div class="radio-card active" data-qc-fp="1"><strong>With Fingerprint</strong><span>Each profile gets its own unique fingerprint</span></div>' +
    '<div class="radio-card" data-qc-fp="0"><strong>Without Fingerprint</strong><span>Standard browser fingerprint</span></div></div></div>' +
    '<p class="form-error" id="qcError" hidden></p>' +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="qcCreate">Create Profiles</button></div>');
  bindClose(m);
  let device = 'PC', fp = true;
  const pick = (attr, fn) => $$(attr, m).forEach((el) => el.addEventListener('click', () => {
    $$(attr, m).forEach((x) => x.classList.remove('active')); el.classList.add('active'); fn(el);
  }));
  pick('[data-qc-device]', (el) => { device = el.getAttribute('data-qc-device'); });
  pick('[data-qc-fp]', (el) => { fp = el.getAttribute('data-qc-fp') === '1'; });
  $('#qcGroup', m).addEventListener('change', (e) => { $('#qcNewGroupWrap', m).hidden = e.target.value !== '__new__'; });
  $('#qcCreate', m).addEventListener('click', async () => {
    const qty = Math.max(1, Math.min(500, parseInt($('#qcQty', m).value, 10) || 0));
    const prefix = $('#qcPrefix', m).value.trim() || 'Profile';
    let group = $('#qcGroup', m).value;
    if (group === '__new__') {
      group = $('#qcNewGroup', m).value.trim();
      if (!group) { const e = $('#qcError', m); e.textContent = 'Please enter the new group name.'; e.hidden = false; return; }
      if (!data.groups.includes(group)) data.groups.push(group);
    }
    if (!canCreate(qty)) return;
    const start = data.profiles.length + 1;
    const list = [];
    for (let i = 0; i < qty; i++) {
      list.push({ id: uid(), name: prefix + ' ' + (start + i), group, tag: '', device,
        fingerprint: fp ? { seed: uid() } : null, proxy: null, status: 'closed',
        lastOpened: null, createdAt: new Date().toISOString() });
    }
    await addProfiles(list);
    closeModal(); renderSection();
    toast('Profiles created', qty + ' profile' + (qty > 1 ? 's' : '') + ' created in ' + group + '.', 'success');
  });
}

/* ---------------- per-profile settings + set proxy ---------------- */
function profileSettingsModal(id) {
  const p = data.profiles.find((x) => x.id === id);
  if (!p) return;
  const m = openModal(modalHead('Profile Settings', p.name) +
    '<label class="field"><span>Profile name</span><input id="psName" value="' + esc(p.name) + '"></label>' +
    '<div class="form-grid">' +
    '<label class="field"><span>Group</span><select id="psGroup">' + groupOptions(p.group || 'Default Group', false) + '</select></label>' +
    '<label class="field"><span>Tag</span><select id="psTag">' + tagOptions(p.tag || '') + '</select></label>' +
    '<label class="field"><span>Device type</span><select id="psDevice">' +
      ['PC', 'Mobile'].map((o) => '<option' + (o === p.device ? ' selected' : '') + '>' + o + '</option>').join('') + '</select></label>' +
    '</div>' +
    '<p class="hint">' + (p.fingerprint ? 'Fingerprint: ' + esc(fpLabel(p)) + ' (unique to this profile).' : 'Fingerprint: standard browser fingerprint.') +
    (p.proxy && p.proxy.detail ? '<br>Proxy: ' + esc(maskProxy(p.proxy.detail)) + ' (' + (p.proxy.enabled ? 'ON' : 'OFF') + ')' : '<br>Proxy: none set.') + '</p>' +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="psSave">Save Changes</button></div>');
  bindClose(m);
  $('#psSave', m).addEventListener('click', async () => {
    const name = $('#psName', m).value.trim();
    if (!name) { toast('Name required', 'Please enter a profile name.', 'error'); return; }
    p.name = name; p.group = $('#psGroup', m).value; p.tag = $('#psTag', m).value; p.device = $('#psDevice', m).value;
    await persistAll(); closeModal(); renderSection();
    toast('Profile saved', p.name + ' has been updated.', 'success');
  });
}
function maskProxy(detail) {
  return String(detail || '').replace(/\/\/[^@/]*@/, '//••••:••••@');
}
function setProxyModal(idOrIds) {
  const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
  const targets = data.profiles.filter((x) => ids.includes(x.id));
  if (!targets.length) return;
  const p = targets[0];
  const m = openModal(modalHead('Set Proxy', 'Choose a saved proxy or add a new one for ' +
    (targets.length > 1 ? targets.length + ' selected profiles' : p.name) +
    '. New proxies are saved to Proxy Resources automatically.') +
    (data.proxies.length
      ? '<label class="field"><span>Saved proxies</span><select id="spSaved"><option value="">— Add a new proxy below —</option>' +
        data.proxies.map((x) => '<option value="' + x.id + '">' + esc(x.name) + ' — ' + esc(maskProxy(x.detail)) + '</option>').join('') + '</select></label>'
      : '<p class="hint" style="margin-bottom:13px">No saved proxies yet — add your first one below.</p>') +
    '<div class="form-grid">' +
    '<label class="field"><span>Type</span><select id="spType"><option>HTTP</option><option>HTTPS</option><option>SOCKS5</option></select></label>' +
    '<label class="field"><span>Host / IP</span><input id="spHost" placeholder="proxy.example.com"></label>' +
    '<label class="field"><span>Port</span><input id="spPort" placeholder="8080" inputmode="numeric"></label>' +
    '<label class="field"><span>Username (optional)</span><input id="spUser"></label>' +
    '<label class="field"><span>Password (optional)</span><input id="spPass" type="password"></label>' +
    '</div><p class="form-error" id="spError" hidden></p>' +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="spSave">Set Proxy</button></div>');
  bindClose(m);
  $('#spSave', m).addEventListener('click', async () => {
    const savedSel = $('#spSaved', m);
    if (savedSel && savedSel.value) {
      const saved = data.proxies.find((x) => x.id === savedSel.value);
      if (saved) targets.forEach((t) => { t.proxy = { enabled: true, detail: saved.detail, proxyId: saved.id }; });
    } else {
      const host = $('#spHost', m).value.trim(), port = $('#spPort', m).value.trim();
      if (!host || !port) { const e = $('#spError', m); e.textContent = 'Please enter the proxy host and port, or choose a saved proxy.'; e.hidden = false; return; }
      const detail = buildProxyDetail($('#spType', m).value, host, port, $('#spUser', m).value.trim(), $('#spPass', m).value);
      const saved = { id: uid(), name: host + ':' + port, type: $('#spType', m).value, detail };
      data.proxies.unshift(saved);
      targets.forEach((t) => { t.proxy = { enabled: true, detail, proxyId: saved.id }; });
    }
    await persistAll(); closeModal(); renderSection();
    toast('Proxy set', (targets.length > 1 ? targets.length + ' profiles now use' : p.name + ' now uses') + ' a proxy (ON).', 'success');
  });
}

/* ---------------- groups / tags / recycle ---------------- */
function viewGroups(c) {
  c.innerHTML =
    '<div class="section-head"><div><h3>Profile Groups</h3><p>Organise profiles into groups. The Default Group always exists.</p></div>' +
    '<div class="head-actions"><button type="button" class="btn btn-primary" id="addGroupBtn">＋ Create Group</button></div></div>' +
    data.groups.map((g) => {
      const count = data.profiles.filter((p) => (p.group || 'Default Group') === g).length;
      return '<div class="list-row"><div class="list-row-main"><strong>' + esc(g) + '</strong>' +
        '<span>' + count + ' profile' + (count === 1 ? '' : 's') + '</span></div>' +
        '<div class="list-row-actions">' +
        '<button type="button" class="btn btn-sm" data-view-group="' + esc(g) + '">View Profiles</button>' +
        (g !== 'Default Group'
          ? '<button type="button" class="btn btn-sm" data-rename-group="' + esc(g) + '">Rename</button>' +
            '<button type="button" class="btn btn-danger btn-sm" data-delete-group="' + esc(g) + '">Delete</button>'
          : '<span class="chip">Default</span>') +
        '</div></div>';
    }).join('');
  $('#addGroupBtn', c).addEventListener('click', () => groupModal(''));
  $$('[data-view-group]', c).forEach((b) => b.addEventListener('click', () => {
    groupFilter = b.getAttribute('data-view-group'); section = 'profiles'; renderSection();
  }));
  $$('[data-rename-group]', c).forEach((b) => b.addEventListener('click', () => groupModal(b.getAttribute('data-rename-group'))));
  $$('[data-delete-group]', c).forEach((b) => b.addEventListener('click', () => {
    const g = b.getAttribute('data-delete-group');
    confirmModal('Delete group?', '"' + g + '" will be deleted. Its profiles move to the Default Group — no profile is deleted.', 'Delete Group', async () => {
      data.groups = data.groups.filter((x) => x !== g);
      data.profiles.forEach((p) => { if (p.group === g) p.group = 'Default Group'; });
      if (groupFilter === g) groupFilter = 'all';
      await persistAll(); renderSection();
      toast('Group deleted', g + ' was deleted. Its profiles are now in the Default Group.');
    });
  }));
}
function groupModal(existing) {
  const m = openModal(modalHead(existing ? 'Rename Group' : 'Create Group', '') +
    '<label class="field"><span>Group name</span><input id="groupName" value="' + esc(existing) + '" placeholder="e.g. Shops"></label>' +
    '<p class="form-error" id="groupError" hidden></p>' +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="groupSave">' + (existing ? 'Save' : 'Create Group') + '</button></div>');
  bindClose(m);
  $('#groupSave', m).addEventListener('click', async () => {
    const name = $('#groupName', m).value.trim();
    const err = $('#groupError', m);
    if (!name) { err.textContent = 'Please enter a group name.'; err.hidden = false; return; }
    if (data.groups.includes(name) && name !== existing) { err.textContent = 'A group with this name already exists.'; err.hidden = false; return; }
    if (existing) {
      data.groups = data.groups.map((g) => g === existing ? name : g);
      data.profiles.forEach((p) => { if (p.group === existing) p.group = name; });
    } else data.groups.push(name);
    await persistAll(); closeModal(); renderSection();
    toast(existing ? 'Group renamed' : 'Group created', name + ' is ready.');
  });
}
function viewTags(c) {
  c.innerHTML =
    '<div class="section-head"><div><h3>Tag Management</h3><p>Colour labels to mark profiles, for example “Warm”, “Ads” or “Client A”.</p></div>' +
    '<div class="head-actions"><button type="button" class="btn btn-primary" id="addTagBtn">＋ Create Tag</button></div></div>' +
    (data.tags.length
      ? data.tags.map((t) => {
          const count = data.profiles.filter((p) => p.tag === t.name).length;
          return '<div class="list-row"><span class="color-dot" style="background:' + esc(t.color || '#7c3aed') + '"></span>' +
            '<div class="list-row-main"><strong>' + esc(t.name) + '</strong><span>' + count + ' profile' + (count === 1 ? '' : 's') + '</span></div>' +
            '<div class="list-row-actions"><button type="button" class="btn btn-danger btn-sm" data-delete-tag="' + esc(t.name) + '">Delete</button></div></div>';
        }).join('')
      : emptyState('⬡', 'No tags yet', 'Create your first tag to label profiles by purpose or client.',
          '<button type="button" class="btn btn-primary" id="emptyTagBtn">＋ Create Tag</button>'));
  const add = () => tagModal();
  const b1 = $('#addTagBtn', c); if (b1) b1.addEventListener('click', add);
  const b2 = $('#emptyTagBtn', c); if (b2) b2.addEventListener('click', add);
  $$('[data-delete-tag]', c).forEach((b) => b.addEventListener('click', () => {
    const name = b.getAttribute('data-delete-tag');
    confirmModal('Delete tag?', 'The tag "' + name + '" will be removed from all profiles. No profile is deleted.', 'Delete Tag', async () => {
      data.tags = data.tags.filter((t) => t.name !== name);
      data.profiles.forEach((p) => { if (p.tag === name) p.tag = ''; });
      await persistAll(); renderSection();
      toast('Tag deleted', name + ' was removed.');
    });
  }));
}
function tagModal() {
  const colors = ['#7c3aed', '#1296f0', '#0d9488', '#f97316', '#dc2626', '#db2777', '#2563eb', '#16a34a'];
  let color = colors[0];
  const m = openModal(modalHead('Create Tag', '') +
    '<label class="field"><span>Tag name</span><input id="tagName" placeholder="e.g. Warm"></label>' +
    '<div class="field"><span>Colour</span><div style="display:flex;gap:9px;flex-wrap:wrap" id="tagColors">' +
    colors.map((col, i) => '<button type="button" data-tag-color="' + col + '" aria-label="Colour ' + col + '" ' +
      'style="width:34px;height:34px;border-radius:50%;background:' + col + ';border:3px solid ' + (i === 0 ? 'var(--text)' : 'transparent') + '"></button>').join('') +
    '</div></div><p class="form-error" id="tagError" hidden></p>' +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="tagSave">Create Tag</button></div>');
  bindClose(m);
  $$('[data-tag-color]', m).forEach((b) => b.addEventListener('click', () => {
    color = b.getAttribute('data-tag-color');
    $$('[data-tag-color]', m).forEach((x) => { x.style.borderColor = x === b ? 'var(--text)' : 'transparent'; });
  }));
  $('#tagSave', m).addEventListener('click', async () => {
    const name = $('#tagName', m).value.trim();
    const err = $('#tagError', m);
    if (!name) { err.textContent = 'Please enter a tag name.'; err.hidden = false; return; }
    if (data.tags.some((t) => t.name === name)) { err.textContent = 'A tag with this name already exists.'; err.hidden = false; return; }
    data.tags.push({ id: uid(), name, color });
    await persistAll(); closeModal(); renderSection();
    toast('Tag created', name + ' can now be added to profiles.');
  });
}
function viewRecycle(c) {
  c.innerHTML =
    '<div class="section-head"><div><h3>Recycle Bin</h3><p>Deleted profiles wait here. Restore them, or delete them permanently.</p></div>' +
    (data.recycle.length ? '<div class="head-actions">' +
      '<button type="button" class="btn btn-soft" id="restoreAllBtn">Restore All (' + data.recycle.length + ')</button>' +
      '<button type="button" class="btn btn-danger" id="emptyAllBtn">Empty All (' + data.recycle.length + ')</button></div>' : '') +
    '</div>' +
    (data.recycle.length
      ? data.recycle.map((p) =>
          '<div class="list-row"><div class="list-row-main"><strong>' + esc(p.name) + '</strong>' +
          '<span>' + esc(p.group || 'Default Group') + ' · Deleted ' + esc(fmtDate(p.deletedAt)) + '</span></div>' +
          '<div class="list-row-actions">' +
          '<button type="button" class="btn btn-soft btn-sm" data-restore="' + p.id + '">Restore</button>' +
          '<button type="button" class="btn btn-danger btn-sm" data-purge="' + p.id + '">Delete Permanently</button>' +
          '</div></div>').join('')
      : emptyState('♻', 'Recycle Bin is empty', 'Profiles you delete will appear here, so nothing is lost by mistake.', ''));
  const emptyAll = $('#emptyAllBtn', c);
  if (emptyAll) emptyAll.addEventListener('click', () => {
    confirmModal('Empty Recycle Bin?', 'All ' + data.recycle.length + ' profile(s) in the Recycle Bin and their saved sessions will be deleted forever. This cannot be undone.', 'Empty All', async () => {
      const n = data.recycle.length;
      data.recycle = [];
      await persistAll(); renderSection();
      toast('Recycle Bin emptied', n + ' profile(s) deleted permanently.');
    });
  });
  const restoreAll = $('#restoreAllBtn', c);
  if (restoreAll) restoreAll.addEventListener('click', () => {
    confirmModal('Restore all profiles?', 'All ' + data.recycle.length + ' profile(s) in the Recycle Bin will go back to Browser Profiles.', 'Restore All', async () => {
      const items = data.recycle.slice();
      items.forEach((p) => { delete p.deletedAt; p.status = 'closed';
        if (!data.profiles.some((x) => x.id === p.id)) data.profiles.push(p); });
      data.recycle = [];
      await persistAll(); renderSection();
      toast('Profiles restored', items.length + ' profile(s) are back in your profile list.', 'success');
    });
  });
  $$('[data-restore]', c).forEach((b) => b.addEventListener('click', async () => {
    const id = b.getAttribute('data-restore');
    const p = data.recycle.find((x) => x.id === id);
    if (!p) return;
    data.recycle = data.recycle.filter((x) => x.id !== id);
    delete p.deletedAt; p.status = 'closed';
    if (!data.profiles.some((x) => x.id === id)) data.profiles.push(p);
    await persistAll(); renderSection();
    toast('Profile restored', p.name + ' is back in your profile list.', 'success');
  }));
  $$('[data-purge]', c).forEach((b) => b.addEventListener('click', () => {
    const id = b.getAttribute('data-purge');
    const p = data.recycle.find((x) => x.id === id);
    confirmModal('Delete permanently?', '"' + (p ? p.name : 'This profile') + '" and its saved session will be deleted forever. This cannot be undone.', 'Delete Permanently', async () => {
      data.recycle = data.recycle.filter((x) => x.id !== id);
      await persistAll(); renderSection();
      toast('Deleted permanently', 'The profile has been removed for good.');
    });
  }));
}

/* ---------------- proxies ---------------- */
function viewProxies(c) {
  c.innerHTML =
    '<div class="section-head"><div><h3>Proxy Resources</h3><p>Your saved proxies. Add one here, or add it while creating a profile — it is saved here automatically.</p></div>' +
    '<div class="head-actions"><button type="button" class="btn btn-primary" id="addProxyBtn">＋ Add Proxy</button></div></div>' +
    (data.proxies.length
      ? data.proxies.map((x) => {
          const used = data.profiles.filter((p) => p.proxy && p.proxy.proxyId === x.id).length;
          return '<div class="list-row"><div class="list-row-main"><strong>' + esc(x.name) + '</strong>' +
            '<span>' + esc(maskProxy(x.detail)) + ' · Used by ' + used + ' profile' + (used === 1 ? '' : 's') +
            (x.lastCheck ? ' · ' + esc(x.lastCheck) : '') + '</span></div>' +
            '<div class="list-row-actions">' +
            '<button type="button" class="btn btn-soft btn-sm" data-check-proxy="' + x.id + '">Check Proxy</button>' +
            '<button type="button" class="btn btn-soft btn-sm" data-edit-proxy="' + x.id + '">Edit</button>' +
            '<button type="button" class="btn btn-danger btn-sm" data-delete-proxy="' + x.id + '">Delete</button>' +
            '</div></div>';
        }).join('')
      : emptyState('⇄', 'No proxies yet', 'Add your first proxy here, or add one while creating a profile — either way it is saved in Proxy Resources.',
          '<button type="button" class="btn btn-primary" id="emptyProxyBtn">＋ Add Proxy</button>'));
  const add = () => proxyModal();
  const b1 = $('#addProxyBtn', c); if (b1) b1.addEventListener('click', add);
  const b2 = $('#emptyProxyBtn', c); if (b2) b2.addEventListener('click', add);
  $$('[data-check-proxy]', c).forEach((b) => b.addEventListener('click', async () => {
    const x = data.proxies.find((p) => p.id === b.getAttribute('data-check-proxy'));
    if (!x) return;
    b.disabled = true; b.textContent = 'Checking…';
    try {
      let msg;
      if (api && api.proxy && api.proxy.check) {
        const res = await api.proxy.check(x.detail);
        if (res && res.ok === false) throw new Error(res.error || res.message || 'Proxy check failed.');
        const bits = [];
        if (res && res.ip) bits.push('IP ' + res.ip);
        if (res && (res.city || res.country)) bits.push([res.city, res.country].filter(Boolean).join(', '));
        if (res && res.isp) bits.push(res.isp);
        if (res && res.seconds) bits.push(res.seconds + 's');
        msg = 'Working' + (bits.length ? ' — ' + bits.join(' · ') : '');
      } else {
        msg = 'Check runs in the Orbit Browser app (browser preview cannot test proxies).';
      }
      x.lastCheck = 'Last check: ' + msg;
      await persistAll(); renderSection();
      toast('Proxy check', x.name + ': ' + msg, 'success');
    } catch (ex) {
      x.lastCheck = 'Last check: failed — ' + ((ex && ex.message) || 'no response');
      await persistAll(); renderSection();
      toast('Proxy check failed', x.name + ': ' + ((ex && ex.message) || 'The proxy did not respond.'), 'error');
    }
  }));
  $$('[data-edit-proxy]', c).forEach((b) => b.addEventListener('click', () => proxyModal(b.getAttribute('data-edit-proxy'))));
  $$('[data-delete-proxy]', c).forEach((b) => b.addEventListener('click', () => {
    const x = data.proxies.find((p) => p.id === b.getAttribute('data-delete-proxy'));
    confirmModal('Delete proxy?', '"' + (x ? x.name : 'This proxy') + '" will be removed from Proxy Resources. Profiles using it will keep their saved proxy setting until you change it.', 'Delete Proxy', async () => {
      data.proxies = data.proxies.filter((p) => p.id !== b.getAttribute('data-delete-proxy'));
      await persistAll(); renderSection();
      toast('Proxy deleted', 'The proxy was removed from Proxy Resources.');
    });
  }));
}
function parseProxyDetailUi(detail) {
  try {
    const u = new URL(String(detail || ''));
    return { type: (u.protocol || 'http:').replace(':', '').toUpperCase(), host: u.hostname || '',
      port: u.port || '', user: decodeURIComponent(u.username || ''), pass: decodeURIComponent(u.password || '') };
  } catch (_) { return { type: 'HTTP', host: '', port: '', user: '', pass: '' }; }
}
function proxyModal(editId) {
  const editing = editId ? data.proxies.find((x) => x.id === editId) : null;
  const cur = editing ? parseProxyDetailUi(editing.detail) : { type: 'HTTP', host: '', port: '', user: '', pass: '' };
  const typeOpts = ['HTTP', 'HTTPS', 'SOCKS5'].map((t) =>
    '<option' + (t === cur.type ? ' selected' : '') + '>' + t + '</option>').join('');
  const m = openModal(modalHead(editing ? 'Edit Proxy' : 'Add Proxy',
      editing ? 'Change the name, type, host, port, username or password. Profiles using this proxy update automatically.'
              : 'Saved to Proxy Resources, ready to attach to any profile.') +
    '<label class="field"><span>Proxy name</span><input id="pxName" placeholder="e.g. US Residential 1" value="' + esc(editing ? editing.name : '') + '"></label>' +
    '<div class="form-grid">' +
    '<label class="field"><span>Type</span><select id="pxType">' + typeOpts + '</select></label>' +
    '<label class="field"><span>Host / IP</span><input id="pxHost" placeholder="proxy.example.com" value="' + esc(cur.host) + '"></label>' +
    '<label class="field"><span>Port</span><input id="pxPort" placeholder="8080" inputmode="numeric" value="' + esc(cur.port) + '"></label>' +
    '<label class="field"><span>Username (optional)</span><input id="pxUser" value="' + esc(cur.user) + '"></label>' +
    '<label class="field"><span>Password (optional)</span><input id="pxPass" type="password" value="' + esc(cur.pass) + '"></label>' +
    '</div><p class="form-error" id="pxError" hidden></p>' +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="pxSave">' + (editing ? 'Save Changes' : 'Add Proxy') + '</button></div>');
  bindClose(m);
  $('#pxSave', m).addEventListener('click', async () => {
    const host = $('#pxHost', m).value.trim(), port = $('#pxPort', m).value.trim();
    if (!host || !port) { const e = $('#pxError', m); e.textContent = 'Please enter the proxy host and port.'; e.hidden = false; return; }
    const detail = buildProxyDetail($('#pxType', m).value, host, port, $('#pxUser', m).value.trim(), $('#pxPass', m).value);
    const name = $('#pxName', m).value.trim() || (host + ':' + port);
    if (editing) {
      editing.name = name; editing.type = $('#pxType', m).value; editing.detail = detail;
      editing.lastCheck = '';
      data.profiles.forEach((pr) => {
        if (pr.proxy && pr.proxy.proxyId === editing.id) pr.proxy.detail = detail;
      });
      await persistAll(); closeModal(); renderSection();
      toast('Proxy updated', 'The proxy was saved. Run Check Proxy to verify it.', 'success');
    } else {
      data.proxies.unshift({ id: uid(), name, type: $('#pxType', m).value, detail });
      await persistAll(); closeModal(); renderSection();
      toast('Proxy added', 'The proxy is saved in Proxy Resources.', 'success');
    }
  });
}

/* ---------------- extensions ---------------- */
async function setDeveloperMode(on) {
  data.settings.developerMode = !!on;
  await persistAll();
  toast('Developer Mode ' + (on ? 'ON' : 'OFF'),
    on ? 'Developer mode will be ON in every profile (applies when a profile opens).'
       : 'Developer mode will be OFF in every profile (applies when a profile opens).',
    'success');
}
function developerModeRow(id) {
  const on = !!(data.settings && data.settings.developerMode);
  return '<div class="list-row" style="margin-bottom:14px"><div class="list-row-main">' +
    '<strong>Developer Mode (all profiles)</strong>' +
    '<span>Turn ON to enable Developer mode on chrome://extensions in every profile. Applies when a profile opens. Currently ' +
    (on ? 'ON' : 'OFF') + '.</span></div>' +
    '<div class="list-row-actions"><label class="switch-row"><span>' + (on ? 'ON' : 'OFF') + '</span>' +
    '<span class="switch"><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') +
    '><span class="switch-track"></span></span></label></div></div>';
}
function viewExtensions(c) {
  c.innerHTML =
    '<div class="section-head"><div><h3>Extension Management</h3><p>Upload your own extension (zip or folder) and assign it to all profiles or only chosen ones. Nothing is preinstalled.</p></div>' +
    '<div class="head-actions"><button type="button" class="btn btn-primary" id="uploadExtZipBtn">⬆ Upload Zip</button>' +
    '<button type="button" class="btn btn-soft" id="uploadExtFolderBtn">⬆ Upload Folder</button>' +
    '<button type="button" class="btn" id="addExtBtn">＋ Add by Path</button></div></div>' +
    developerModeRow('devModeToggle') +
    (data.extensions.length
      ? data.extensions.map((x) => {
          const assigned = x.assigned === 'all' ? 'All profiles'
            : (Array.isArray(x.assigned) && x.assigned.length ? x.assigned.length + ' profile' + (x.assigned.length === 1 ? '' : 's') : 'No profiles');
          return '<div class="list-row"><div class="list-row-main"><strong>' + esc(x.name) +
            (x.version ? ' <span class="chip">v' + esc(x.version) + '</span>' : '') + '</strong>' +
            '<span>' + esc(x.description || x.path || '') + (x.description || x.path ? ' · ' : '') + 'Assigned to: ' + assigned + '</span></div>' +
            '<div class="list-row-actions">' +
            '<label class="switch-row"><span>' + (x.enabled ? 'Enabled' : 'Disabled') + '</span>' +
            '<span class="switch"><input type="checkbox" data-ext-toggle="' + x.id + '"' + (x.enabled ? ' checked' : '') + '><span class="switch-track"></span></span></label>' +
            '<button type="button" class="btn btn-soft btn-sm" data-ext-assign="' + x.id + '">Assign</button>' +
            '<button type="button" class="btn btn-danger btn-sm" data-ext-delete="' + x.id + '">Delete</button>' +
            '</div></div>';
        }).join('')
      : emptyState('⬢', 'No extensions yet', 'Orbit Browser comes with no preinstalled extensions. Upload your own extension zip or folder, then assign it to all profiles or only the ones you choose.',
          '<button type="button" class="btn btn-primary" id="emptyExtZipBtn">⬆ Upload Zip</button> ' +
          '<button type="button" class="btn btn-soft" id="emptyExtFolderBtn">⬆ Upload Folder</button>'));
  const add = () => extensionModal();
  const b1 = $('#addExtBtn', c); if (b1) b1.addEventListener('click', add);
  const bz = $('#uploadExtZipBtn', c); if (bz) bz.addEventListener('click', () => uploadExtensionUi('zip'));
  const bf = $('#uploadExtFolderBtn', c); if (bf) bf.addEventListener('click', () => uploadExtensionUi('folder'));
  const dm = $('#devModeToggle', c);
  if (dm) dm.addEventListener('change', async () => { await setDeveloperMode(dm.checked); renderSection(); });
  const ez = $('#emptyExtZipBtn', c); if (ez) ez.addEventListener('click', () => uploadExtensionUi('zip'));
  const ef = $('#emptyExtFolderBtn', c); if (ef) ef.addEventListener('click', () => uploadExtensionUi('folder'));
  $$('[data-ext-toggle]', c).forEach((t) => t.addEventListener('change', async () => {
    const x = data.extensions.find((e) => e.id === t.getAttribute('data-ext-toggle'));
    if (x) { x.enabled = t.checked; await persistAll(); renderSection();
      toast('Extension ' + (t.checked ? 'enabled' : 'disabled'), x.name + ' is now ' + (t.checked ? 'enabled' : 'disabled') + '.'); }
  }));
  $$('[data-ext-assign]', c).forEach((b) => b.addEventListener('click', () => assignExtensionModal(b.getAttribute('data-ext-assign'))));
  $$('[data-ext-delete]', c).forEach((b) => b.addEventListener('click', () => {
    const x = data.extensions.find((e) => e.id === b.getAttribute('data-ext-delete'));
    confirmModal('Delete extension?', '"' + (x ? x.name : 'This extension') + '" will be removed from Orbit Browser and from every profile.', 'Delete Extension', async () => {
      if (x && api && api.extension && api.extension.removeFiles) {
        try { await api.extension.removeFiles(x.path); } catch (e) {}
      }
      data.extensions = data.extensions.filter((e) => e.id !== b.getAttribute('data-ext-delete'));
      await persistAll(); renderSection();
      toast('Extension deleted', 'The extension was removed.');
    });
  }));
}
async function uploadExtensionUi(kind) {
  if (!api || !api.extension) {
    toast('Upload unavailable', 'Extension upload works in the Orbit Browser app.', 'warning');
    return;
  }
  let res;
  try {
    res = kind === 'folder' ? await api.extension.uploadFolder() : await api.extension.uploadZip();
  } catch (e) {
    toast('Upload failed', String((e && e.message) || e), 'warning');
    return;
  }
  if (!res || res.canceled) return;
  if (!res.ok) {
    toast('Upload failed', res.error || 'The extension could not be uploaded.', 'warning');
    return;
  }
  const ext = res.extension;
  data.extensions = data.extensions.filter((e) => e.id !== ext.id);
  data.extensions.unshift(ext);
  await persistAll(); closeModal(); renderSection();
  // Main process already shows the 'Extension uploaded' toast.
}
function extensionModal() {
  const m = openModal(modalHead('Add Extension', 'Upload an extension zip or folder — it is copied into Orbit Browser and assigned to all profiles. Or add an existing folder by path.') +
    '<div class="radio-cards" style="margin-bottom:14px">' +
    '<div class="radio-card" id="extUploadZip"><strong>⬆ Upload Zip</strong><span>Choose a .zip containing manifest.json</span></div>' +
    '<div class="radio-card" id="extUploadFolder"><strong>⬆ Upload Folder</strong><span>Choose the extension folder itself</span></div>' +
    '</div>' +
    '<label class="field"><span>Extension name (optional — read from manifest.json)</span><input id="extName" placeholder="e.g. My Helper Extension"></label>' +
    '<label class="field"><span>Or folder path on this PC</span><input id="extPath" placeholder="C:\\Extensions\\my-extension"></label>' +
    '<label class="field"><span>Description (optional)</span><input id="extDesc" placeholder="What this extension does"></label>' +
    '<p class="form-error" id="extError" hidden></p>' +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="extSave">Add Extension</button></div>');
  bindClose(m);
  $('#extUploadZip', m).addEventListener('click', () => uploadExtensionUi('zip'));
  $('#extUploadFolder', m).addEventListener('click', () => uploadExtensionUi('folder'));
  $('#extSave', m).addEventListener('click', async () => {
    const err = (msg) => { const e = $('#extError', m); e.textContent = msg; e.hidden = false; };
    const folderPath = $('#extPath', m).value.trim();
    if (!folderPath) { err('Enter the extension folder path, or use Upload Zip / Upload Folder above.'); return; }
    let info = null;
    if (api && api.extension && api.extension.validatePath) {
      let res;
      try { res = await api.extension.validatePath(folderPath); } catch (e) { err(String((e && e.message) || e)); return; }
      if (!res || !res.ok) { err((res && res.error) || 'That folder is not a valid extension.'); return; }
      info = res;
    }
    const name = $('#extName', m).value.trim() || (info && info.name) || '';
    if (!name) { err('Please enter the extension name.'); return; }
    data.extensions.unshift({ id: uid(), name,
      path: info ? info.path : folderPath,
      description: $('#extDesc', m).value.trim() || (info ? info.description : ''),
      version: info ? info.version : '',
      enabled: true, assigned: 'all', profiles: 'all', source: 'manual-path' });
    await persistAll(); closeModal(); renderSection();
    toast('Extension added', name + ' is enabled and assigned to all profiles. Use Assign to change that.', 'success');
  });
}
function assignExtensionModal(id) {
  const x = data.extensions.find((e) => e.id === id);
  if (!x) return;
  const assigned = Array.isArray(x.assigned) ? x.assigned : [];
  const m = openModal(modalHead('Assign Extension',
      x.name + ' — uploaded once, assign it to any profiles. No need to upload again.') +
    '<div class="field"><span>Assign to</span><div class="radio-cards">' +
    '<div class="radio-card' + (x.assigned === 'all' ? ' active' : '') + '" data-assign-mode="all"><strong>All Profiles</strong><span>Every profile, including new ones</span></div>' +
    '<div class="radio-card' + (x.assigned !== 'all' ? ' active' : '') + '" data-assign-mode="custom"><strong>Choose Profiles</strong><span>Tick only the profiles you want below</span></div>' +
    '</div></div>' +
    '<p class="hint" id="assignCount" style="margin-bottom:10px"></p>' +
    '<div id="assignListWrap"' + (x.assigned === 'all' ? ' hidden' : '') + '>' +
    (data.profiles.length
      ? '<div class="check-list">' + data.profiles.map((p) =>
          '<label><span class="big-check"><input type="checkbox" data-assign-profile="' + p.id + '"' +
          (assigned.includes(p.id) ? ' checked' : '') + '><i></i></span>' + esc(p.name) +
          ' <span class="hint">(' + esc(p.group || 'Default Group') + ')</span></label>').join('') + '</div>'
      : '<p class="hint" style="margin-bottom:13px">No profiles yet — create a profile first, or use Assign All so new profiles get this extension automatically.</p>') +
    '</div>' +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="assignSave">Save Assignment</button></div>');
  bindClose(m);
  let mode = x.assigned === 'all' ? 'all' : 'custom';
  const updateAssignCount = () => {
    const el = $('#assignCount', m);
    if (!el) return;
    if (mode === 'all') {
      el.textContent = 'Assigned to all ' + data.profiles.length +
        ' profile(s), and to every new profile automatically.';
    } else {
      const n = $$('[data-assign-profile]', m).filter((cb) => cb.checked).length;
      el.textContent = n
        ? n + ' profile(s) selected.'
        : 'No profiles selected — saving will unassign this extension from every profile.';
    }
  };
  $$('[data-assign-mode]', m).forEach((el) => el.addEventListener('click', () => {
    mode = el.getAttribute('data-assign-mode');
    $$('[data-assign-mode]', m).forEach((y) => y.classList.toggle('active', y === el));
    $('#assignListWrap', m).hidden = mode === 'all';
    updateAssignCount();
  }));
  $$('[data-assign-profile]', m).forEach((cb) =>
    cb.addEventListener('change', updateAssignCount));
  updateAssignCount();
  $('#assignSave', m).addEventListener('click', async () => {
    x.assigned = mode === 'all' ? 'all'
      : $$('[data-assign-profile]', m).filter((cb) => cb.checked).map((cb) => cb.getAttribute('data-assign-profile'));
    x.profiles = x.assigned;
    await persistAll(); closeModal(); renderSection();
    toast('Assignment saved', x.name + ' is assigned to ' + (x.assigned === 'all' ? 'all profiles' : x.assigned.length + ' profile(s)') + '.', 'success');
  });
}

/* ---------------- team ---------------- */
function viewTeam(c) {
  const lim = limits();
  const members = data.team;
  c.innerHTML =
    '<div class="section-head"><div><h3>Team Management</h3><p>Add team members who can sign in and work with shared profiles. Your ' +
    esc(plan().name) + ' plan allows ' + lim.team + ' team member' + (lim.team === 1 ? '' : 's') + '.</p></div>' +
    '<div class="head-actions"><button type="button" class="btn btn-primary" id="addMemberBtn">＋ Add Member</button></div></div>' +
    '<div class="list-row"><span class="avatar">' + esc(((data.user && data.user.name) || 'O').charAt(0).toUpperCase()) + '</span>' +
    '<div class="list-row-main"><strong>' + esc((data.user && data.user.name) || 'You') + '</strong>' +
    '<span>' + esc((data.user && data.user.email) || '') + '</span></div><span class="chip">Owner</span></div>' +
    (members.length
      ? members.map((t) =>
          '<div class="list-row"><span class="avatar">' + esc((t.name || '?').charAt(0).toUpperCase()) + '</span>' +
          '<div class="list-row-main"><strong>' + esc(t.name) + '</strong><span>' + esc(t.email) + '</span></div>' +
          '<span class="chip">' + esc(t.role || 'Member') + '</span>' +
          '<div class="list-row-actions"><button type="button" class="btn btn-danger btn-sm" data-remove-member="' + t.id + '">Remove</button></div></div>').join('')
      : emptyState('👥', 'No team members yet', 'Add a team member so they can sign in with their own email and password and work with you.',
          '<button type="button" class="btn btn-primary" id="emptyMemberBtn">＋ Add Member</button>'));
  const add = () => memberModal();
  const b1 = $('#addMemberBtn', c); if (b1) b1.addEventListener('click', add);
  const b2 = $('#emptyMemberBtn', c); if (b2) b2.addEventListener('click', add);
  $$('[data-remove-member]', c).forEach((b) => b.addEventListener('click', () => {
    const t = data.team.find((x) => x.id === b.getAttribute('data-remove-member'));
    confirmModal('Remove team member?', '"' + (t ? t.name : 'This member') + '" will lose access to your team.', 'Remove Member', async () => {
      data.team = data.team.filter((x) => x.id !== b.getAttribute('data-remove-member'));
      await persistAll(); renderSection();
      toast('Member removed', 'The team member was removed.');
    });
  }));
}
function memberModal() {
  const m = openModal(modalHead('Add Team Member', 'They will sign in with this email and password.') +
    '<label class="field"><span>Full name</span><input id="tmName" placeholder="Member name"></label>' +
    '<label class="field"><span>Email</span><input id="tmEmail" type="email" placeholder="member@example.com"></label>' +
    '<label class="field"><span>Password</span><input id="tmPass" type="password" placeholder="At least 6 characters"></label>' +
    '<p class="form-error" id="tmError" hidden></p>' +
    '<div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="tmSave">Add Member</button></div>');
  bindClose(m);
  $('#tmSave', m).addEventListener('click', async () => {
    const name = $('#tmName', m).value.trim(), email = $('#tmEmail', m).value.trim(), pass = $('#tmPass', m).value;
    const err = $('#tmError', m);
    const fail = (msg) => { err.textContent = msg; err.hidden = false; };
    if (!name) return fail('Please enter the member name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Please enter a valid email address.');
    if (!pass || pass.length < 6) return fail('Password must be at least 6 characters.');
    if (limits().team >= 0 && data.team.length >= limits().team) {
      return fail('Your plan team limit is full (' + limits().team + ' member' + (limits().team === 1 ? '' : 's') + '). Upgrade your plan to add more members.');
    }
    const btn = $('#tmSave', m); btn.disabled = true; btn.textContent = 'Adding…';
    try {
      if (api && api.team && api.team.add) {
        const res = await api.team.add(name, email, pass);
        if (res && res.ok === false) throw new Error(res.error || res.message || 'Could not add this member.');
      }
      data.team.push({ id: uid(), name, email, role: 'Member' });
      await persistAll(); closeModal(); renderSection();
      toast('Team member added', name + ' can now sign in with ' + email + '.', 'success');
    } catch (ex) {
      fail((ex && ex.message) || 'Could not add this member. Please try again.');
      btn.disabled = false; btn.textContent = 'Add Member';
    }
  });
}

/* ---------------- settings ---------------- */
function viewSettings(c) {
  const on = !!data.settings.notifications;
  c.innerHTML =
    '<div class="section-head"><div><h3>Settings</h3><p>Notifications, theme colours, the browser engine and app updates.</p></div></div>' +
    '<div class="grid grid-2">' +

    '<div class="card"><h3 style="margin-bottom:6px">Browser Engine</h3>' +
    '<p class="hint">Orbit Browser comes with nothing preinstalled — the engine is downloaded by the app itself, one time.</p>' +
    '<div class="progress-wrap"><div class="progress-top"><span>' +
    (engine.installed ? 'Engine installed' : engine.downloading ? 'Downloading engine…' : 'Engine not downloaded') +
    '</span><span id="enginePct">' + (engine.installed ? '100%' : Math.round(engine.percent) + '%') + '</span></div>' +
    '<div class="progress-bar"><div class="progress-fill" id="engineFill" style="width:' +
    (engine.installed ? 100 : Math.min(100, engine.percent)) + '%"></div></div>' +
    '<p class="progress-note" id="engineNote"></p></div>' +
    '<div style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap">' +
    (engine.installed
      ? '<span class="chip">✓ Ready to create and open profiles</span>'
      : '<button type="button" class="btn btn-primary" id="downloadEngineBtn"' + (engine.downloading ? ' disabled' : '') + '>' +
        (engine.downloading ? 'Downloading…' : '⬇ Download Engine') + '</button>') +
    '</div></div>' +

    '<div class="card"><h3 style="margin-bottom:6px">Notifications</h3>' +
    '<div class="setting-row"><div><h4>Orbit Browser notifications</h4>' +
    '<p>Welcome messages, engine download and update alerts. Currently <strong>' + (on ? 'ON' : 'OFF') + '</strong>.</p></div>' +
    '<label class="switch-row"><span>' + (on ? 'ON' : 'OFF') + '</span>' +
    '<span class="switch"><input type="checkbox" id="settingsNotifToggle"' + (on ? ' checked' : '') + '><span class="switch-track"></span></span></label></div>' +
    '<div class="setting-row"><div><h4>Saves PC space</h4>' +
    '<p>Orbit Browser keeps your PC light automatically, so your profiles take less space.</p></div>' +
    '<span class="chip">Always on</span></div>' +
    '<div class="setting-row"><div><h4>Developer Mode (all profiles)</h4>' +
    '<p>Enable Developer mode on chrome://extensions in every profile. Applies when a profile opens. Currently <strong>' +
    (data.settings.developerMode ? 'ON' : 'OFF') + '</strong>.</p></div>' +
    '<label class="switch-row"><span>' + (data.settings.developerMode ? 'ON' : 'OFF') + '</span>' +
    '<span class="switch"><input type="checkbox" id="settingsDevModeToggle"' +
    (data.settings.developerMode ? ' checked' : '') + '><span class="switch-track"></span></span></label></div>' +
    '<div class="setting-row"><div><h4>App version</h4><p>Orbit Browser ' + esc(appInfo.version || '—') +
    '<br>What\'s new in 2.2.5: drag/Ctrl/Shift select, right-click menu, bulk proxy, random fingerprints, Update this app button, faster parallel update download.' +
    (updateState.available ? '<br><strong>Update available' + (updateState.version ? ': version ' + esc(updateState.version) : '') + '</strong>' : '') +
    '</p></div><div style="display:flex;gap:9px;flex-wrap:wrap">' +
    '<button type="button" class="btn" id="checkUpdateBtn"' + (updateState.checking ? ' disabled' : '') + '>' +
    (updateState.checking ? 'Checking…' : 'Check for Updates') + '</button>' +
    (updateState.available ? '<button type="button" class="btn btn-primary" id="installUpdateBtn">Install Update</button>' : '') +
    '</div></div></div>' +


    '<div class="card" style="grid-column:1/-1"><h3 style="margin-bottom:6px">Sync Status</h3>' +
    '<p class="hint">Profile sessions saved on the server, so your logins open on another PC with the same account.</p>' +
    '<div class="progress-wrap"><div class="progress-top"><span>' +
    (syncStatus.uploading ? 'Syncing sessions…' : syncStatus.pending > 0 ? 'Sync pending' :
      syncStatus.total && syncStatus.synced >= syncStatus.total ? '✓ All sessions synced' : 'Sessions synced') +
    '</span><span>' + syncStatus.synced + '/' + syncStatus.total + ' · ' + syncStatus.percent + '%</span></div>' +
    '<div class="progress-bar"><div class="progress-fill" style="width:' + Math.min(100, syncStatus.percent) + '%"></div></div>' +
    '<p class="progress-note">' +
    (syncStatus.pending > 0 ? syncStatus.pending + ' session(s) still uploading — keep the app open. ' : '') +
    (syncStatus.missing > 0 && !syncStatus.pending ? syncStatus.missing + ' profile(s) have no saved session yet. ' : '') +
    (syncStatus.lastSync ? 'Last sync: ' + esc(syncStatus.lastSync) : 'Last sync: not yet') +
    '</p></div></div>' +
    '<div class="card" style="grid-column:1/-1"><h3 style="margin-bottom:6px">Theme Colours</h3>' +
    '<p class="hint">Pick a theme — the whole app changes instantly and your choice is saved.</p>' +
    '<div class="theme-grid">' +
    Object.keys(THEMES).map((id) =>
      '<button type="button" class="theme-card' + (data.theme === id ? ' active' : '') + '" data-theme-card="' + id + '">' +
      themeSwatches(id) + '<strong>' + esc(THEMES[id].name) + '</strong>' +
      '<span>' + (data.theme === id ? 'Active theme' : 'Click to apply') + '</span></button>').join('') +
    '</div></div>' +
    '</div>';

  renderEngineProgress();
  if (api && api.sync && api.sync.status) {
    api.sync.status().then((res) => {
      const st = res && (res.syncStatus || res);
      if (st && typeof st.total === 'number' &&
          JSON.stringify(st) !== JSON.stringify(syncStatus)) {
        syncStatus = Object.assign(syncStatus, st);
        if (section === 'settings') renderSection();
      }
    }).catch(() => {});
  }
  const dl = $('#downloadEngineBtn', c);
  if (dl) dl.addEventListener('click', startEngineDownload);
  $('#settingsNotifToggle', c).addEventListener('change', (e) => { setNotifications(e.target.checked); renderSection(); });
  const sdm = $('#settingsDevModeToggle', c);
  if (sdm) sdm.addEventListener('change', async () => { await setDeveloperMode(sdm.checked); renderSection(); });
  $$('[data-theme-card]', c).forEach((b) => b.addEventListener('click', () => {
    applyTheme(b.getAttribute('data-theme-card'), true);
    toast('Theme changed', THEMES[data.theme].name + ' is now active.');
  }));
  $('#checkUpdateBtn', c).addEventListener('click', async () => {
    updateState.checking = true; renderSection();
    try {
      if (api && api.update && api.update.check) {
        const res = await api.update.check();
        if (res && (res.available || res.updateAvailable)) {
          updateState.available = true; updateState.version = res.version || '';
          toast('Update available', 'A new Orbit Browser version is ready to install.');
        } else {
          updateState.available = false;
          toast('You are up to date', 'Orbit Browser ' + (appInfo.version || '') + ' is the latest version.', 'success');
        }
      } else {
        toast('Updates', 'Update checks run in the Orbit Browser app (browser preview cannot check).');
      }
    } catch (ex) {
      toast('Update check failed', (ex && ex.message) || 'Please check your internet connection and try again.', 'error');
    } finally {
      updateState.checking = false;
      renderUpdateButton();
      if (section === 'settings') renderSection();
    }
  });
  const install = $('#installUpdateBtn', c);
  if (install) install.addEventListener('click', () => installUpdateFlow(install));
}

function renderUpdateButton() {
  const b = $('#sideUpdateBtn');
  if (!b) return;
  b.hidden = !updateState.available;
  const label = $('#sideUpdateLabel');
  if (label && !b.disabled) label.textContent = 'Update this app' + (updateState.version ? ' ' + updateState.version : '');
}
async function installUpdateFlow(btn) {
  const label = btn ? btn.querySelector('.side-label') : null;
  if (btn) { btn.disabled = true; if (label) label.textContent = 'Installing…'; else btn.textContent = 'Installing…'; }
  try {
    if (api && api.update && api.update.install) {
      const res = await api.update.install();
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Update failed. Please try again.');
    }
    toast('Installing update', 'Orbit Browser will restart when the update is ready.');
  } catch (ex) {
    toast('Update failed', (ex && ex.message) || 'Please try again later.', 'error');
    if (btn) { btn.disabled = false; if (label) renderUpdateButton(); else btn.textContent = 'Install Update'; }
  }
}
/* ---------------- how to use ---------------- */
function viewHowTo(c) {
  const steps = [
    ['Sign up or log in', 'Create your account once. You stay signed in on this computer until you log out yourself.'],
    ['Download the engine', 'Nothing is preinstalled. After sign-up, click Download Engine in the notification (or in Settings) and wait for the progress bar to reach 100%.'],
    ['Create a profile', 'Use Create Profile for full control (Profile → Fingerprint → Proxy), or Quick Create to make several profiles at once.'],
    ['Add a proxy (optional)', 'Attach a saved proxy or add a new one — new proxies are saved in Proxy Resources automatically. Use the ON/OFF switch in the list to enable or disable it.'],
    ['Open profiles', 'Click Open on a profile, or tick several profiles and use Open Selected — they open one by one with a 10-second gap.'],
    ['Organise your work', 'Use groups and tags to organise profiles, extensions to add your tools, and Team Management to invite your team.'],
    ['Upgrade when you need more', 'Open Upgrade Plan to compare plans, choose a duration, and pay with crypto. Your plan activates after approval.'],
  ];
  c.innerHTML =
    '<div class="section-head"><div><h3>How to Use Orbit Browser</h3><p>Watch the short video, then follow the steps below.</p></div></div>' +
    '<div class="video-box">' +
    (appInfo.videoPath
      ? '<video controls preload="metadata" src="' + esc(appInfo.videoPath) + '"></video>'
      : '<div class="video-empty">▶<br>The how-to video will appear here in the Orbit Browser app.</div>') +
    '</div>' +
    '<div class="card"><ol class="how-steps">' +
    steps.map((s) => '<li><div><strong>' + esc(s[0]) + '</strong><span>' + esc(s[1]) + '</span></div></li>').join('') +
    '</ol></div>';
}

/* ---------------- profile settings (account) ---------------- */
function planCardHtml() {
  const lim = limits(), unlim = isUnlimitedPlan();
  const exp = data.planExpires ? new Date(data.planExpires).toLocaleDateString() : 'No expiry';
  const row = (label, v) => '<div class="summary-line"><span>' + label + '</span><strong>' + fmtLimit(v) + '</strong></div>';
  return '<div class="card" style="margin-bottom:16px"><h3 style="margin-bottom:6px">Current Plan: ' +
    esc(unlim ? 'Unlimited' : plan().name) + '</h3>' +
    '<p class="hint" style="margin-bottom:12px">Plan aur quota server se fresh aata hai. Expiry: ' + esc(exp) + '</p>' +
    row('Profiles', lim.profiles) + row('New profiles / day', lim.newPerDay) +
    row('Openings / day', lim.openingsPerDay) + row('Team members', lim.team) + '</div>';
}
function viewAccount(c) {
  const u = data.user || {};
  c.innerHTML =
    '<div class="section-head"><div><h3>Profile Settings</h3><p>Your picture, name and password.</p></div></div>' +
    planCardHtml() +
    '<div class="grid grid-2">' +
    '<div class="card"><h3 style="margin-bottom:16px">Your Profile</h3>' +
    '<div class="pic-row"><span class="avatar avatar-big" id="accountPic">' +
    (u.avatar ? '<img alt="" src="' + esc(u.avatar) + '">' : esc((u.name || u.email || 'O').charAt(0).toUpperCase())) + '</span>' +
    '<div><label class="btn btn-soft" for="picInput" style="cursor:pointer">Change Picture</label>' +
    '<input id="picInput" type="file" accept="image/*" hidden>' +
    '<p class="hint" style="margin-top:8px">PNG or JPG. Shown in the top-right account menu.</p></div></div>' +
    '<label class="field"><span>Full name</span><input id="accName" value="' + esc(u.name || '') + '"></label>' +
    '<label class="field"><span>Email</span><input value="' + esc(u.email || '') + '" disabled></label>' +
    '<button type="button" class="btn btn-primary" id="accSave">Save Changes</button></div>' +

    '<div class="card"><h3 style="margin-bottom:16px">Change Password</h3>' +
    '<label class="field"><span>Current password</span><input id="pwCurrent" type="password" autocomplete="current-password"></label>' +
    '<label class="field"><span>New password</span><input id="pwNew" type="password" autocomplete="new-password" placeholder="At least 6 characters"></label>' +
    '<label class="field"><span>Confirm new password</span><input id="pwConfirm" type="password" autocomplete="new-password"></label>' +
    '<p class="form-error" id="pwError" hidden></p>' +
    '<button type="button" class="btn btn-primary" id="pwSave">Change Password</button></div>' +
    '</div>';

  $('#picInput', c).addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      data.user.avatar = reader.result;
      await persistAll(); renderAccount(); renderSection();
      toast('Picture updated', 'Your profile picture has been changed.', 'success');
    };
    reader.readAsDataURL(file);
  });
  $('#accSave', c).addEventListener('click', async () => {
    const name = $('#accName', c).value.trim();
    if (!name) { toast('Name required', 'Please enter your name.', 'error'); return; }
    data.user.name = name;
    await persistAll(); renderAccount(); renderSection();
    toast('Profile saved', 'Your name has been updated.', 'success');
  });
  $('#pwSave', c).addEventListener('click', async () => {
    const cur = $('#pwCurrent', c).value, nw = $('#pwNew', c).value, cf = $('#pwConfirm', c).value;
    const err = $('#pwError', c);
    const fail = (msg) => { err.textContent = msg; err.hidden = false; };
    if (!cur) return fail('Please enter your current password.');
    if (!nw || nw.length < 6) return fail('New password must be at least 6 characters.');
    if (nw !== cf) return fail('New password and confirmation do not match.');
    err.hidden = true;
    const btn = $('#pwSave', c); btn.disabled = true; btn.textContent = 'Changing…';
    try {
      if (api && api.account && api.account.changePassword) {
        const res = await api.account.changePassword(cur, nw);
        if (res && res.ok === false) throw new Error(res.error || res.message || 'Could not change the password.');
      }
      $('#pwCurrent', c).value = ''; $('#pwNew', c).value = ''; $('#pwConfirm', c).value = '';
      toast('Password changed', 'Your new password is active from your next login.', 'success');
    } catch (ex) {
      fail((ex && ex.message) || 'Could not change the password. Please check your current password.');
    } finally {
      btn.disabled = false; btn.textContent = 'Change Password';
    }
  });
}

/* ---------------- upgrade plan ---------------- */
function durationInfo() { return DURATIONS.find((d) => d.months === upgradeState.months) || DURATIONS[0]; }
function priceFor(monthly) {
  const d = durationInfo();
  const full = monthly * d.months;
  const total = full * (1 - d.discount / 100);
  return { monthly, full, total, saved: full - total, discount: d.discount, months: d.months };
}
function customMonthly() {
  const cu = upgradeState.custom;
  return Math.max(7, cu.profiles * 0.06 + cu.openings * 0.005 + cu.team * 2);
}
function viewUpgrade(c) {
  const d = durationInfo();
  const chosenPlan = DISPLAY_PLANS.find((p) => p.id === upgradeState.planId) || DISPLAY_PLANS[1];
  const chosen = { name: chosenPlan.name + ' Plan', price: chosenPlan.id === 'enterprise' ? { monthly:100, full:100, total:100, saved:0, discount:0, months:1 } : priceFor(chosenPlan.price) };
  const addr = PAY_ADDRESSES[upgradeState.network];
  const networkName = upgradeState.network === 'trc20' ? 'USDT — TRC20 (Tron network)' : 'USDT — BEP20 (BNB Smart Chain)';

  c.innerHTML =
    '<div class="section-head"><div><h3>Upgrade Plan</h3><p>You are on the <strong>' + esc(isUnlimitedPlan() ? 'Unlimited' : plan().name) +
    '</strong> plan. Choose a plan and duration — every price below updates live.</p></div></div>' +

    '<div class="duration-row" role="group" aria-label="Duration">' +
    DURATIONS.map((x) => '<button type="button" class="duration-btn' + (x.months === d.months ? ' active' : '') +
      '" data-duration="' + x.months + '">' + x.months + ' Month' + (x.months > 1 ? 's' : '') +
      '<small>' + (x.discount ? 'Save ' + x.discount + '%' : 'Standard price') + '</small></button>').join('') +
    '</div>' +

    '<div class="grid grid-4" style="margin-bottom:16px">' +
    DISPLAY_PLANS.map((p) => {
      const pr = p.id === 'enterprise' ? { monthly:100, full:100, total:100, saved:0, discount:0, months:1 } : priceFor(p.price);
      const current = data.plan === p.id;
      return '<div class="card plan-card' + (current ? ' current' : '') + (upgradeState.planId === p.id ? ' selected' : '') + '">' +
        (current ? '<span class="chip plan-tag">Current</span>' : '') +
        '<div class="plan-name">' + esc(p.name) + '</div>' +
        '<div class="plan-price">' + money(pr.total) + '<small> / ' + pr.months + ' month' + (pr.months > 1 ? 's' : '') + '</small></div>' +
        '<div class="plan-was">' + (pr.saved > 0
          ? '<s>' + money(pr.full) + '</s><span class="plan-save">Save ' + money(pr.saved) + ' (' + pr.discount + '%)</span>'
          : (p.price ? money(p.price) + ' per month' : 'Free forever')) + '</div>' +
        '<ul class="plan-feats">' +
        '<li><b>' + (p.profiles < 0 ? 'Unlimited' : p.profiles) + '</b> profiles</li>' +
        '<li><b>' + (p.newPerDay < 0 ? 'Unlimited' : p.newPerDay) + '</b> new profiles / day</li>' +
        '<li><b>' + (p.openingsPerDay < 0 ? 'Unlimited' : p.openingsPerDay.toLocaleString()) + '</b> openings / day</li>' +
        '<li><b>' + (p.team < 0 ? 'Unlimited' : p.team) + '</b> team member' + (p.team === 1 ? '' : 's') + '</li>' + (p.id === 'enterprise' ? '<li>Expiry: <b>1 month</b></li>' : '') + '</ul>' +
        (current
          ? '<button type="button" class="btn" disabled>Current Plan</button>'
          : '<button type="button" class="btn ' + (upgradeState.planId === p.id ? 'btn-primary' : 'btn-soft') +
            '" data-choose-plan="' + p.id + '">' + (upgradeState.planId === p.id ? '✓ Selected' : 'Choose ' + esc(p.name)) + '</button>') +
        '</div>';
    }).join('') +
    '</div>' +

    '<div class="grid grid-2">' +
    '<div class="card"><h3 style="margin-bottom:6px">Payment</h3>' +
    '<p class="hint">Pay with USDT on one network below, then submit your proof. Your plan activates after approval.</p>' +
    '<div class="radio-cards" style="margin-top:14px">' +
    '<div class="radio-card' + (upgradeState.network === 'trc20' ? ' active' : '') + '" data-network="trc20"><strong>USDT · TRC20</strong><span>Tron network</span></div>' +
    '<div class="radio-card' + (upgradeState.network === 'bep20' ? ' active' : '') + '" data-network="bep20"><strong>USDT · BEP20</strong><span>BNB Smart Chain</span></div></div>' +
    '<div class="addr-box"><code id="payAddress">' + esc(addr) + '</code>' +
    '<button type="button" class="btn btn-soft btn-sm" id="copyAddress">Copy Address</button></div>' +
    '<div class="warn-box">⚠ <strong>Network warning:</strong> send only <strong>' + esc(networkName) +
    '</strong> to this address. Sending on the wrong network will lose your payment — it cannot be recovered.</div>' +
    '<div class="summary-line"><span>Selected plan</span><strong>' + esc(chosen.name) + '</strong></div>' +
    '<div class="summary-line"><span>Duration</span><strong>' + chosen.price.months + ' month' + (chosen.price.months > 1 ? 's' : '') +
    (d.discount ? ' (−' + d.discount + '%)' : '') + '</strong></div>' +
    '<div class="summary-line"><span>Total to pay</span><span class="summary-total" id="payTotal">' + money(chosen.price.total) + ' USDT</span></div>' +
    '</div></div>' +

    '<div class="card" style="margin-top:16px" id="upgradeFormCard"><h3 style="margin-bottom:6px">Submit Payment Proof</h3>' +
    '<p class="hint" style="margin-bottom:16px">Note: please enter the same username as your registered Orbit Browser account, so we can activate the plan on the correct account.</p>' +
    '<div class="form-grid">' +
    '<label class="field"><span>Username (registered account)</span><input id="upUsername" value="' + esc((data.user && data.user.name) || '') + '" placeholder="Your registered username"></label>' +
    '<label class="field"><span>Email</span><input id="upEmail" type="email" value="' + esc((data.user && data.user.email) || '') + '" placeholder="you@example.com"></label>' +
    '<label class="field"><span>Contact (WhatsApp / Telegram, optional)</span><input id="upContact" placeholder="+92… or @username"></label>' +
    '<label class="field"><span>Transaction Hash (TxHash)</span><input id="upTx" placeholder="Paste your TxHash"></label>' +
    '<label class="field"><span>Payment proof screenshot</span><input id="upProof" type="file" accept="image/*"></label>' +
    '</div><p class="form-error" id="upError" hidden></p>' +
    '<button type="button" class="btn btn-primary" id="upSubmit">Submit Upgrade Request — ' + money(chosen.price.total) + ' USDT</button>' +
    '</div>';

  $$('[data-duration]', c).forEach((b) => b.addEventListener('click', () => {
    upgradeState.months = parseInt(b.getAttribute('data-duration'), 10);
    renderSection(); // live totals everywhere
  }));
  $$('[data-choose-plan]', c).forEach((b) => b.addEventListener('click', () => {
    upgradeState.planId = b.getAttribute('data-choose-plan');
    renderSection();
    const card = $('#upgradeFormCard'); if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }));
  $$('[data-network]', c).forEach((el) => el.addEventListener('click', () => {
    upgradeState.network = el.getAttribute('data-network'); renderSection();
  }));
  $('#copyAddress', c).addEventListener('click', async () => {
    const text = PAY_ADDRESSES[upgradeState.network];
    try { await navigator.clipboard.writeText(text); }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (e2) {}
      ta.remove();
    }
    toast('Address copied', 'The ' + (upgradeState.network === 'trc20' ? 'TRC20' : 'BEP20') + ' address is copied. Double-check the network before sending.', 'success');
  });
  $('#upSubmit', c).addEventListener('click', async () => {
    const username = $('#upUsername', c).value.trim();
    const email = $('#upEmail', c).value.trim();
    const contact = $('#upContact', c).value.trim();
    const txHash = $('#upTx', c).value.trim();
    const proofFile = $('#upProof', c).files && $('#upProof', c).files[0];
    const err = $('#upError', c);
    const fail = (msg) => { err.textContent = msg; err.hidden = false; };
    if (!username) return fail('Please enter your registered username.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Please enter a valid email address.');
    if (!txHash && !proofFile) return fail('Please add your payment proof screenshot or your TxHash.');
    err.hidden = true;
    const btn = $('#upSubmit', c); btn.disabled = true; btn.textContent = 'Submitting…';
    const readProof = () => new Promise((resolve) => {
      if (!proofFile) return resolve(null);
      const r = new FileReader();
      r.onload = () => resolve({ name: proofFile.name, type: proofFile.type, dataUrl: r.result });
      r.onerror = () => resolve({ name: proofFile.name, type: proofFile.type, dataUrl: '' });
      r.readAsDataURL(proofFile);
    });
    try {
      const proof = await readProof();
      const payload = {
        planId: upgradeState.planId,
        planName: chosen.name,
        custom: null,
        months: d.months, discountPercent: d.discount,
        monthlyPrice: Math.round(chosen.price.monthly * 100) / 100,
        totalUsdt: Math.round(chosen.price.total * 100) / 100,
        network: upgradeState.network === 'trc20' ? 'TRC20' : 'BEP20',
        payAddress: PAY_ADDRESSES[upgradeState.network],
        username, email, contact, txHash, proof,
      };
      if (api && api.upgrade && api.upgrade.submit) {
        const res = await api.upgrade.submit(payload);
        if (res && res.ok === false) throw new Error(res.error || res.message || 'Could not submit your upgrade request.');
      }
      $('#upgradeFormCard', c).innerHTML = '<h3 style="margin-bottom:12px">Request Submitted ✓</h3>' +
        '<div class="success-box">' + esc(UPGRADE_SUCCESS) + '</div>';
      notify('Upgrade request submitted', 'Your payment proof is pending approval. Your selected plan will activate on this account once approved.');
      window.scrollTo(0, 0);
    } catch (ex) {
      fail((ex && ex.message) || 'Could not submit your upgrade request. Please try again.');
      btn.disabled = false;
      btn.textContent = 'Submit Upgrade Request — ' + money(chosen.price.total) + ' USDT';
    }
  });
}

/* ---------------- init + events ---------------- */
function closeMenus(except) {
  ['themeMenu', 'bellMenu', 'accountMenu'].forEach((id) => {
    const el = document.getElementById(id);
    if (el && el !== except) el.hidden = true;
  });
}
function bindShell() {
  $('#tabLogin').addEventListener('click', () => setAuthMode('login'));
  $('#tabRegister').addEventListener('click', () => setAuthMode('register'));
  $('#authForm').addEventListener('submit', handleAuth);
  $$('#sideNav .side-item, .side-bottom .side-item[data-section]').forEach((b) =>
    b.addEventListener('click', () => { section = b.getAttribute('data-section'); renderSection(); }));
  $('#sideLogout').addEventListener('click', logout);
  const sideUpd = $('#sideUpdateBtn');
  if (sideUpd) sideUpd.addEventListener('click', () => installUpdateFlow(sideUpd));
  renderUpdateButton();
  $('#upgradeBtn').addEventListener('click', () => { section = 'upgrade'; renderSection(); });
  $('#themeBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#themeMenu'); const open = menu.hidden;
    closeMenus(); renderThemeMenu(); menu.hidden = !open;
  });
  $('#bellBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#bellMenu'); const open = menu.hidden;
    closeMenus(); renderNotifications(); menu.hidden = !open;
  });
  $('#bellToggle').addEventListener('change', (e) => setNotifications(e.target.checked));
  $('#accountBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#accountMenu'); const open = menu.hidden;
    closeMenus(); menu.hidden = !open;
  });
  $('#menuProfileSettings').addEventListener('click', () => { closeMenus(); section = 'account'; renderSection(); });
  $('#menuSettings').addEventListener('click', () => { closeMenus(); section = 'settings'; renderSection(); });
  $('#menuLogout').addEventListener('click', () => { closeMenus(); logout(); });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.menu-wrap')) closeMenus();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeMenus(); closeModal(); } });
}
function bindEvents() {
  if (!api || !api.on) return;
  try {
    api.on('engine:progress', (payload) => {
      const p = typeof payload === 'number' ? payload : (payload && payload.percent);
      if (typeof p === 'number') {
        engine.downloading = p < 100; engine.percent = p;
        if (p >= 100) engine.installed = true;
        renderEngineProgress();
        if (p >= 100 && (section === 'settings' || section === 'profiles')) renderSection();
      }
    });
    api.on('update:available', (payload) => {
      updateState.available = true;
      updateState.version = (payload && (payload.latest || payload.version)) || '';
      renderUpdateButton();
      notify('Update available', 'A new Orbit Browser version is ready. Click Update this app to install it.');
      if (section === 'settings') renderSection();
    });
    api.on('update:progress', (payload) => {
      const pct = payload && typeof payload.percent === 'number' ? payload.percent : null;
      if (pct === null) return;
      const b = $('#sideUpdateBtn');
      if (b && b.disabled) { const l = $('#sideUpdateLabel'); if (l) l.textContent = 'Downloading ' + pct + '%'; }
      const inst = $('#installUpdateBtn');
      if (inst && inst.disabled) inst.textContent = 'Downloading ' + pct + '%';
    });
    api.on('profile:closed', (payload) => {
      const id = payload && (payload.id || payload.profileId);
      if (payload && payload.running) applyRunningIds(payload.running);
      const p = data.profiles.find((x) => x.id === id);
      if (p) p.status = 'closed';
      persistAll();
      if (section === 'profiles') renderSection();
    });
    api.on('account:refresh-plan', () => { refreshPlan(false); });
    api.on('sync:status', (payload) => {
      if (payload && typeof payload.total === 'number') {
        syncStatus = Object.assign(syncStatus, payload);
        if (section === 'settings') renderSection();
      }
    });
    api.on('data:refresh', async () => {
      try {
        const fresh = normalize(await api.data.get());
        if (fresh && fresh.user) { data = fresh; renderAccount(); renderSidePlan(); renderSection(); }
      } catch (e) {}
    });
    api.on('toast', (payload) => {
      if (!payload) return;
      if (typeof payload === 'string') toast(payload, '');
      else toast(payload.title || 'Orbit Browser', payload.body || payload.message || '', payload.type || '');
    });
  } catch (e) {}
}
async function init() {
  bindShell(); bindEvents();
  if (api && api.data && api.data.get) {
    try { data = normalize(await api.data.get()); } catch (e) { data = emptyData(); }
  } else {
    // Browser preview: restore only what the preview itself saved; otherwise EMPTY.
    try {
      const saved = localStorage.getItem('orbit-demo-data');
      data = saved ? normalize(JSON.parse(saved)) : emptyData();
    } catch (e) { data = emptyData(); }
  }
  applyTheme(data.theme || 'violet', false);
  if (data.user && data.user.email) {
    await enterApp(false); // persistent sign-in
  } else {
    showAuth(); // first screen: only Sign Up / Login, nothing preinstalled
  }
}
window.addEventListener('focus', () => { refreshPlan(false); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshPlan(false); });
document.addEventListener('DOMContentLoaded', init);
