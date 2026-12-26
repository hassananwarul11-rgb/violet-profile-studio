// Session recovery test: admin ne naya password set kiya, server blob purani
// key se hai, lekin main PC par local Cookies maujood hain. Naye password
// login (nayi sync key) par blob nayi key se re-encrypt ho jana chahiye aur
// local files mehfooz rehni chahiyein. Chalao: node tests/session-recovery.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-recovery-test-'));
process.env.ORBIT_DATA_DIR = tmp;
const require = createRequire(import.meta.url);
const core = require('../src/main/core.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL'), name, extra); };

const email = 'user@test.local';
const oldKey = core.deriveSyncKey(email, 'oldpass1');
const newKey = core.deriveSyncKey(email, 'newpass1');

// Profile jiska local session main PC par hai
const profile = { id: 'prof-recovery-1', name: 'Recovery Profile' };
const root = path.join(core.PROFILES_DIR, profile.id, 'Default');
fs.mkdirSync(path.join(root, 'Network'), { recursive: true });
fs.mkdirSync(path.join(root, 'Local Storage', 'leveldb'), { recursive: true });
const cookiesContent = 'FAKE-COOKIES-DB-CONTENT-12345';
fs.writeFileSync(path.join(root, 'Network', 'Cookies'), cookiesContent);
fs.writeFileSync(path.join(root, 'Local Storage', 'leveldb', '000003.log'), 'local-storage-data');
fs.writeFileSync(path.join(core.PROFILES_DIR, profile.id, 'Local State'), '{"os_crypt":{}}');

// Purane password se harvest (server par gaya blob yahi hai)
const savedAt = core.harvestProfileSession(profile, oldKey);
ok('harvest old key', !!savedAt);
const blobBefore = core.readSessionEnc(profile.id);
ok('blob old key se decrypt', !!core.decryptSession(oldKey, profile.id, blobBefore.enc));
let newKeyFails = false;
try { core.decryptSession(newKey, profile.id, blobBefore.enc); } catch (_) { newKeyFails = true; }
ok('blob nayi key se decrypt fail (password badla)', newKeyFails);

// Naye password login par recovery
const r = core.recoverProfileSession(profile, newKey);
ok('recovery status recovered', r.status === 'recovered', JSON.stringify(r));
const blobAfter = core.readSessionEnc(profile.id);
ok('blob badal gaya', blobAfter.enc !== blobBefore.enc && blobAfter.saved_at >= blobBefore.saved_at);
const payload = core.decryptSession(newKey, profile.id, blobAfter.enc);
ok('nayi key se decrypt ok', !!payload);
ok('cookies payload mein mehfooz',
  Buffer.from(payload.files['Network/Cookies'], 'base64').toString() === cookiesContent);
ok('local Cookies file mehfooz',
  fs.readFileSync(path.join(root, 'Network', 'Cookies'), 'utf8') === cookiesContent);
ok('local storage mehfooz',
  fs.readFileSync(path.join(root, 'Local Storage', 'leveldb', '000003.log'), 'utf8') === 'local-storage-data');

// Dobara recovery: ab ok, blob dobara nahi badalta
const r2 = core.recoverProfileSession(profile, newKey);
ok('dusri dafa status ok', r2.status === 'ok');
ok('blob dobara nahi badla', core.readSessionEnc(profile.id).enc === blobAfter.enc);

// Dusri device simulation: sirf blob hai, local folder khali -> restore
const profile2 = { id: 'prof-recovery-1', name: 'Recovery Profile' };
fs.rmSync(path.join(core.PROFILES_DIR, profile.id, 'Default'), { recursive: true, force: true });
ok('restore nayi key se', core.restoreProfileSession(profile2, newKey) === true);
ok('restore ke baad Cookies wapas',
  fs.readFileSync(path.join(root, 'Network', 'Cookies'), 'utf8') === cookiesContent);

// Unrecoverable: blob purani key ka, local session nahi -> kuch wipe nahi
const profile3 = { id: 'prof-no-local', name: 'No Local' };
const enc3 = core.encryptSession(oldKey, profile3.id, { files: { 'Network/Cookies': Buffer.from('x').toString('base64') }, fields: {} });
fs.mkdirSync(path.dirname(core.sessionEncPath(profile3.id)), { recursive: true });
fs.writeFileSync(core.sessionEncPath(profile3.id), JSON.stringify({ v: 1, saved_at: Date.now(), enc: enc3 }));
const r3 = core.recoverProfileSession(profile3, newKey);
ok('local na ho to unrecoverable', r3.status === 'unrecoverable');
ok('unrecoverable blob mehfooz', core.readSessionEnc(profile3.id).enc === enc3);
ok('restore fail par false, folder wipe nahi', core.restoreProfileSession(profile3, newKey) === false);

console.log(`\n${pass} pass, ${fail} fail`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
