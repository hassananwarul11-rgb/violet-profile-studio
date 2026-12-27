// Missing-session upload test: main PC par 50 profiles ki local Cookies
// hain lekin server par sirf kuch ki session blob hai. Login/sync plan
// sirf missing/stale wali upload kare, running skip ho, local data
// mehfooz rahe, aur upload ke baad dobara plan khaali ho.
// Chalao: node tests/missing-session-upload.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-missing-session-test-'));
process.env.ORBIT_DATA_DIR = tmp;
const require = createRequire(import.meta.url);
const core = require('../src/main/core.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL'), name, extra); };

const key = core.deriveSyncKey('user@test.local', 'password1');
const past = new Date(Date.now() - 60 * 60 * 1000);

function makeProfile(id, { cookies = true, mtime = past } = {}) {
  const profile = { id, name: id };
  if (cookies) {
    const root = path.join(core.PROFILES_DIR, id, 'Default');
    fs.mkdirSync(path.join(root, 'Network'), { recursive: true });
    const f = path.join(root, 'Network', 'Cookies');
    fs.writeFileSync(f, 'COOKIES-' + id);
    fs.utimesSync(f, mtime, mtime);
    fs.writeFileSync(path.join(core.PROFILES_DIR, id, 'Local State'), '{"os_crypt":{}}');
  }
  return profile;
}

// 50 profiles: pehli 20 ki server session current hai, baqi 30 missing.
const profiles = [];
const serverSavedAt = {};
for (let i = 1; i <= 50; i++) {
  const p = makeProfile('prof-' + i);
  profiles.push(p);
  if (i <= 20) {
    const savedAt = core.harvestProfileSession(p, key);
    serverSavedAt[p.id] = savedAt; // server ke paas yahi blob hai
  } else {
    serverSavedAt[p.id] = 0; // server par session nahi
  }
}
// Missing wali ek profile chal rahi hai: skip honi chahiye.
const running = new Set(['prof-21']);

const plan = core.planMissingSessionUploads(profiles, serverSavedAt, running, key);
ok('plan sirf missing wali (29)', plan.length === 29, 'plan=' + plan.length);
ok('current server session wali plan mein nahi',
  plan.every((x) => parseInt(x.profile.id.split('-')[1], 10) > 21));
ok('running profile skip', plan.every((x) => x.profile.id !== 'prof-21'));
ok('missing wali harvest action', plan.every((x) => x.action === 'harvest'));

// Queue execute simulation: harvest + server update, local mehfooz.
for (const item of plan) {
  const savedAt = core.harvestProfileSession(item.profile, key);
  if (savedAt) serverSavedAt[item.profile.id] = savedAt;
}
ok('harvest ke baad blob decrypt hota hai', (() => {
  const blob = core.readSessionEnc('prof-22');
  const payload = core.decryptSession(key, 'prof-22', blob.enc);
  return Buffer.from(payload.files['Network/Cookies'], 'base64').toString() === 'COOKIES-prof-22';
})());
ok('local Cookies mehfooz',
  fs.readFileSync(path.join(core.PROFILES_DIR, 'prof-22', 'Default', 'Network', 'Cookies'), 'utf8') === 'COOKIES-prof-22');

// Dobara login: wohi kaam baar baar nahi (running wali ab bhi skip).
const plan2 = core.planMissingSessionUploads(profiles, serverSavedAt, running, key);
ok('dobara plan khaali', plan2.length === 0, 'plan=' + plan2.length);

// Blob tayyar hai lekin server par nahi gaya: upload action, harvest nahi.
const pUpload = makeProfile('prof-upload-only');
const blobSavedAt = core.harvestProfileSession(pUpload, key);
const plan3 = core.planMissingSessionUploads([pUpload], { 'prof-upload-only': 0 }, new Set(), key);
ok('tayyar blob sirf upload', plan3.length === 1 && plan3[0].action === 'upload');
ok('blob saved_at barkarar', core.readSessionEnc('prof-upload-only').saved_at === blobSavedAt);

// Server blob purana, local session naya: harvest.
const pStale = makeProfile('prof-stale');
const staleSavedAt = core.harvestProfileSession(pStale, key);
const newer = new Date(Date.now() + 5000);
const staleCookies = path.join(core.PROFILES_DIR, 'prof-stale', 'Default', 'Network', 'Cookies');
fs.writeFileSync(staleCookies, 'COOKIES-NEWER');
fs.utimesSync(staleCookies, newer, newer);
const plan4 = core.planMissingSessionUploads([pStale], { 'prof-stale': staleSavedAt }, new Set(), key);
ok('purana server blob, naya local: harvest', plan4.length === 1 && plan4[0].action === 'harvest');

// Local session nahi (dusri device ki khaali profile): kabhi upload nahi.
const pEmpty = makeProfile('prof-empty', { cookies: false });
ok('khaali profile skip',
  core.planMissingSessionUploads([pEmpty], { 'prof-empty': 0 }, new Set(), key).length === 0);

// Jaan boojh kar logout: skip.
const pLogout = makeProfile('prof-logout');
pLogout.logged_out_at = Date.now();
ok('logout wali skip',
  core.planMissingSessionUploads([pLogout], { 'prof-logout': 0 }, new Set(), key).length === 0);

// Restore ke baad wohi session dobara upload nahi hoti.
const pRestore = { id: 'prof-22', name: 'prof-22' };
fs.rmSync(path.join(core.PROFILES_DIR, 'prof-22', 'Default'), { recursive: true, force: true });
ok('restore ok', core.restoreProfileSession(pRestore, key) === true);
ok('restore ke baad plan khaali',
  core.planMissingSessionUploads([pRestore], { 'prof-22': serverSavedAt['prof-22'] }, new Set(), key).length === 0);

console.log(`\n${pass} pass, ${fail} fail`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
