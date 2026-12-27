'use strict';
/* Orbit Browser preload: renderer ko sirf window.orbit nested API milta hai.
 * Main process data format Python app jaisa hai (theme naam, current_user,
 * usage opens/new); yahan renderer shape mein translate hota hai taake
 * dono taraf ka code apni jagah saaf rahe. Password yahan store nahi hota. */
const { contextBridge, ipcRenderer } = require('electron');

const EVENT_CHANNELS = ['engine:progress', 'update:available', 'update:progress', 'profile:closed', 'toast', 'account:refresh-plan', 'data:refresh', 'sync:status'];
const THEME_ID = { 'Violet Orbit': 'violet', 'Navy Classic': 'navy', 'Teal Emerald': 'teal', 'Orange Dark': 'orange', 'Light Clean': 'light' };
const THEME_NAME = { violet: 'Violet Orbit', navy: 'Navy Classic', teal: 'Teal Emerald', orange: 'Orange Dark', light: 'Light Clean' };

let lastMainData = null; // data:save merge ke liye (server/session fields bachane)

function on(channel, callback) {
  if (!EVENT_CHANNELS.includes(channel) || typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

function toRenderer(d, runningIds) {
  // Status ka asal source main process ka running Map hai. data.json /
  // server se aaya status ('Ready'/'Running') renderer ke 'open' se match
  // nahi karta tha, is liye sync refresh par Close button Open ban jata tha.
  const runningSet = new Set(runningIds || []);
  if (!d || typeof d !== 'object') return null;
  lastMainData = d;
  const cu = d.current_user || {};
  return {
    theme: THEME_ID[d.theme] || d.theme || 'violet',
    user: cu.email ? { name: cu.name || cu.email.split('@')[0], email: cu.email, avatar: cu.avatar || '' } : null,
    plan: (d.server && d.server.plan) || d.plan || 'free',
    planExpires: d.plan_expires || (d.server && d.server.plan_expires) || null,
    customLimits: d.customLimits || ((d.server && d.server.limits && Object.keys(d.server.limits).length) ? {
      profiles: d.server.limits.profiles, newPerDay: d.server.limits.new_per_day,
      openingsPerDay: d.server.limits.opens_per_day, team: d.server.limits.team } : null),
    profiles: (d.profiles || []).map((p) => Object.assign({}, p,
      { status: runningSet.has(p.id) ? 'open' : 'closed' })),
    groups: d.groups || ['Default Group'],
    tags: (d.tags || []).map((t) => (typeof t === 'string' ? { id: 'tag-' + t, name: t, color: '#7c3aed' } : t)),
    recycle: d.recycle || [],
    proxies: d.proxies || [],
    extensions: d.extensions || [],
    team: d.team || [],
    settings: { notifications: !(d.settings && d.settings.notifications === false),
      developerMode: Boolean(d.settings && d.settings.developer_mode === true) },
    usage: {
      openingsToday: (d.usage && d.usage.opens) || 0,
      newToday: (d.usage && d.usage.new) || 0,
      usageDate: (d.usage && d.usage.date) || '',
    },
    notifications: d.notifications || [],
  };
}

function toMainPatch(patch) {
  const p = Object.assign({}, patch || {});
  const out = {};
  if (p.theme !== undefined) out.theme = THEME_NAME[p.theme] || p.theme;
  if (p.user !== undefined) {
    out.current_user = p.user
      ? { name: p.user.name || '', email: p.user.email || '', avatar: p.user.avatar || '' }
      : { name: '', email: '' };
    out.user = p.user ? (p.user.email || '') : '';
  }
  if (p.plan !== undefined) out.plan = p.plan;
  if (p.customLimits !== undefined) out.customLimits = p.customLimits;
  for (const k of ['profiles', 'groups', 'recycle', 'proxies', 'extensions', 'team', 'notifications']) {
    if (p[k] !== undefined) out[k] = p[k];
  }
  if (p.tags !== undefined) out.tags = p.tags; // objects hi save (renderer shape)
  if (p.settings !== undefined) {
    out.settings = Object.assign({}, (lastMainData && lastMainData.settings) || {},
      { notifications: p.settings.notifications !== false,
        developer_mode: p.settings.developerMode === true });
  }
  if (p.usage !== undefined) {
    out.usage = Object.assign({}, (lastMainData && lastMainData.usage) || {}, {
      opens: p.usage.openingsToday || 0,
      new: p.usage.newToday || 0,
      date: p.usage.usageDate || '',
    });
  }
  return out;
}

contextBridge.exposeInMainWorld('orbit', {
  data: {
    get: async () => {
      const res = await ipcRenderer.invoke('data:get');
      return toRenderer(res && res.data ? res.data : res, res && res.running);
    },
    save: async (patch) => {
      const merged = Object.assign({}, lastMainData || {}, toMainPatch(patch));
      const res = await ipcRenderer.invoke('data:save', merged);
      if (res && res.data) lastMainData = res.data;
      return res;
    },
  },
  auth: {
    login: (email, password) => ipcRenderer.invoke('auth:login', { email, password }),
    signup: (name, email, password) => ipcRenderer.invoke('auth:signup', { name, email, password }),
    logout: () => ipcRenderer.invoke('auth:logout'),
  },
  account: {
    refreshPlan: async () => {
      const res = await ipcRenderer.invoke('account:refreshPlan');
      if (res && res.data) lastMainData = res.data;
      return res;
    },
    changePassword: (currentPassword, newPassword) => ipcRenderer.invoke('account:changePassword',
      { current_password: currentPassword, new_password: newPassword }),
  },
  sync: { status: () => ipcRenderer.invoke('sync:status') },
  engine: {
    status: () => ipcRenderer.invoke('engine:status'),
    download: () => ipcRenderer.invoke('engine:download'),
  },
  profile: {
    open: (id) => ipcRenderer.invoke('profile:open', { id }),
    close: (id) => ipcRenderer.invoke('profile:close', { id }),
    running: () => ipcRenderer.invoke('profile:running'),
    focus: (id) => ipcRenderer.invoke('profile:focus', { id }),
  },
  proxy: { check: (detail) => ipcRenderer.invoke('proxy:check', detail) },
  extension: {
    uploadZip: () => ipcRenderer.invoke('extension:uploadZip'),
    uploadFolder: () => ipcRenderer.invoke('extension:uploadFolder'),
    validatePath: (path) => ipcRenderer.invoke('extension:validatePath', { path }),
    removeFiles: (path) => ipcRenderer.invoke('extension:removeFiles', { path }),
  },
  team: { add: (name, email, password) => ipcRenderer.invoke('team:add', { name, email, password }) },
  upgrade: { submit: (payload) => ipcRenderer.invoke('upgrade:submit', payload) },
  update: {
    check: () => ipcRenderer.invoke('update:check'),
    install: (info) => ipcRenderer.invoke('update:install', info),
  },
  app: { info: () => ipcRenderer.invoke('app:info') },
  window: {
    setMode: (mode) => ipcRenderer.invoke('window:setMode', mode === 'login' ? 'login' : 'main'),
  },
  on,
});
