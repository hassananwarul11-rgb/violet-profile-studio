// Sync status test: Settings card ke numbers sahi hon — synced X/total,
// uploading baqi, missing, percent, last sync, live state.
// Chalao: node tests/sync-status.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

process.env.ORBIT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-sync-status-test-'));
const require = createRequire(import.meta.url);
const core = require('../src/main/core.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL'), name, extra); };

const profiles = Array.from({ length: 50 }, (_, i) => ({ id: 'p' + i }));
const server = {};
for (let i = 0; i < 50; i++) server['p' + i] = { saved_at: 1000 + i, has_plain: true, v: 3 };

// Sab synced
let st = core.computeSyncStatus(profiles, server, [], '2026-12-27 06:03', false);
ok('50/50 synced', st.synced === 50 && st.total === 50 && st.percent === 100, JSON.stringify(st));
ok('state synced, pending 0', st.state === 'synced' && st.pending === 0 && st.missing === 0);
ok('last sync barkarar', st.lastSync === '2026-12-27 06:03');
ok('uploading false', st.uploading === false);

// 30 server par, 20 queue mein uploading
const partial = {};
for (let i = 0; i < 30; i++) partial['p' + i] = { saved_at: 1000, has_plain: true, v: 3 };
const pending = Array.from({ length: 20 }, (_, i) => 'p' + (30 + i));
st = core.computeSyncStatus(profiles, partial, pending, '', true);
ok('30 synced, 20 pending', st.synced === 30 && st.pending === 20, JSON.stringify(st));
ok('percent 60', st.percent === 60);
ok('state syncing + uploading', st.state === 'syncing' && st.uploading === true);
ok('missing 0 jab sab queue mein', st.missing === 0);

// Purana blob server par lekin queue mein hai: synced nahi ginti
st = core.computeSyncStatus(profiles, server, ['p0', 'p1'], '', true);
ok('queue wali synced se bahar', st.synced === 48 && st.pending === 2);

// Koi session nahi, queue khaali: partial + missing
st = core.computeSyncStatus(profiles, {}, [], '', false);
ok('0 synced, 50 missing', st.synced === 0 && st.missing === 50 && st.state === 'partial');

// Khaali list
st = core.computeSyncStatus([], {}, [], '', false);
ok('khaali list 100%', st.total === 0 && st.percent === 100 && st.state === 'synced');

// File-only blob (has_plain nahi) synced nahi ginti: login nahi deti
const fileOnly = {};
for (let i = 0; i < 50; i++) fileOnly['p' + i] = { saved_at: 2000, has_plain: false };
st = core.computeSyncStatus(profiles, fileOnly, [], '', false);
ok('file-only 0 synced, 50 missing', st.synced === 0 && st.missing === 50 && st.state === 'partial', JSON.stringify(st));

// Wiring: Settings card + live event + IPC maujood
const main = fs.readFileSync(new URL('../src/main/main.js', import.meta.url), 'utf8');
const preload = fs.readFileSync(new URL('../src/preload.js', import.meta.url), 'utf8');
const renderer = fs.readFileSync(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
ok('main sync:status IPC + publish', main.includes("ipcMain.handle('sync:status'") && main.includes("send('sync:status'"));
ok('upload queue live progress bhejti hai', main.includes('refreshSyncStatus(pendingIds'));
ok('preload sync API + event', preload.includes('sync: { status:') && preload.includes("'sync:status'"));
ok('Settings Sync Status card', renderer.includes('Sync Status') && renderer.includes('Sessions synced'));
ok('renderer live event sunta hai', renderer.includes("api.on('sync:status'"));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
