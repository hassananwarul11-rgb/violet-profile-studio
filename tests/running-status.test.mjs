// Open/Close button glitch test (Anwar, 2026-12-27): multiple profiles
// khuli hon to Close button baar baar gayab/Open ban jata tha. Wajah:
// focus par syncDown server ka 'Ready' status running profile par
// overwrite kar deta tha aur renderer ko running list milti hi nahi thi.
// Fix: status hamesha main process ke running Map se lagta hai.
// Saath mein open profile select par window front lane ka script test.
// Chalao: node tests/running-status.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-running-test-'));
process.env.ORBIT_DATA_DIR = tmp;
const require = createRequire(import.meta.url);
const core = require('../src/main/core.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL'), name, extra); };

// 19 profiles khuli, baqi band — Anwar wala asal scene
const profiles = Array.from({ length: 50 }, (_, i) => ({ id: 'p' + i, status: 'Ready' }));
const runningIds = profiles.slice(0, 19).map((p) => p.id);
core.applyRunningStatus(profiles, runningIds);
ok('19 running profiles Running', profiles.slice(0, 19).every((p) => p.status === 'Running'));
ok('baqi 31 Ready', profiles.slice(19).every((p) => p.status === 'Ready'));

// Sync refresh simulate: server se har profile ka status 'Ready' aata hai
// (publicProfileData), phir running Map se status dobara lagta hai
const incoming = profiles.map((p) => ({ id: p.id, status: 'Ready' }));
for (const inc of incoming) {
  const local = profiles.find((p) => p.id === inc.id);
  const copy = Object.assign({}, inc);
  delete copy.status; // main.js syncDown yahi karta hai
  Object.assign(local, copy);
  local.status = runningIds.includes(local.id) ? 'Running' : 'Ready';
}
ok('sync refresh ke baad bhi 19 Running barkarar',
  profiles.filter((p) => p.status === 'Running').length === 19);

// Renderer labels: running = open (Close button), baqi closed (Open button)
const rendererProfiles = profiles.map((p) => Object.assign({}, p));
core.applyRunningStatus(rendererProfiles, runningIds, 'open', 'closed');
ok('renderer mein 19 open (Close button)',
  rendererProfiles.filter((p) => p.status === 'open').length === 19);
ok('renderer mein 31 closed (Open button)',
  rendererProfiles.filter((p) => p.status === 'closed').length === 31);

// Renderer se aaya ghalat status ('open' band profile par) theek ho jata hai
const stale = [{ id: 'a', status: 'open' }, { id: 'b', status: 'closed' }];
core.applyRunningStatus(stale, ['b']);
ok('band profile ka stale open status Ready', stale[0].status === 'Ready');
ok('running profile ka stale closed status Running', stale[1].status === 'Running');

// Koi running na ho / khaali list par crash nahi
ok('khaali running list sab Ready',
  core.applyRunningStatus([{ id: 'x', status: 'Running' }], [])[0].status === 'Ready');
ok('null profiles par crash nahi', core.applyRunningStatus(null, ['x']) === null);

// Focus script: sahi pid, foreground calls, ghalat pid par null
const script = core.buildFocusWindowScript(4242);
ok('focus script mein pid hai', script.includes('$targetPid = 4242'));
ok('focus script SetForegroundWindow karta hai', script.includes('SetForegroundWindow'));
ok('focus script minimized window restore karta hai', script.includes('IsIconic'));
ok('focus script sirf visible window leta hai', script.includes('IsWindowVisible'));
ok('ghalat pid par script null', core.buildFocusWindowScript('abc') === null);
ok('zero pid par script null', core.buildFocusWindowScript(0) === null);

// Wiring: preload running list renderer tak, main sync status ignore,
// renderer row click par focus, close par running list
const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const main = read('src/main/main.js');
const preload = read('src/preload.js');
const renderer = read('src/renderer/app.js');
ok('main syncDown incoming status delete karta hai', main.includes('delete incoming.status'));
ok('main data save par running status lagata hai',
  main.includes('applyRunningStatus(next.profiles, running.keys())'));
ok('main profile:focus IPC hai', main.includes("ipcMain.handle('profile:focus'"));
ok('preload data.get running list bhejta hai', preload.includes('res && res.running'));
ok('preload profile.focus hai', preload.includes("ipcRenderer.invoke('profile:focus'"));
ok('renderer row click open profile focus karta hai',
  renderer.includes('api.profile.focus(id)'));
ok('renderer profile:closed running list lagata hai',
  renderer.includes('applyRunningIds(payload.running)'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
