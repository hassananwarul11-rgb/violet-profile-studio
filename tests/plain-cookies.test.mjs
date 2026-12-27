// Plain cookie sync test: DPAPI-bandhi Cookies file doosray PC par login
// nahi deti. Plain export (key A) -> encrypted blob -> import (key B)
// round-trip, purana file-only blob upgrade, logout/running/missing skip.
// Cookie values test mein bhi print nahi hoti.
// Chalao: node tests/plain-cookies.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

process.env.ORBIT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-plain-cookies-test-'));
const require = createRequire(import.meta.url);
const core = require('../src/main/core.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL'), name, extra); };

const syncKey = core.deriveSyncKey('user@test.local', 'password1');
const keyA = crypto.randomBytes(32); // PC A ki DPAPI jaisi key
const keyB = crypto.randomBytes(32); // PC B ki alag key

function makeProfile(id, opts = {}) {
  const profile = { id, name: id, ...opts };
  const root = path.join(core.PROFILES_DIR, id, 'Default');
  fs.mkdirSync(path.join(root, 'Network'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Network', 'Cookies'), 'SQLITE-FAKE');
  fs.writeFileSync(path.join(core.PROFILES_DIR, id, 'Local State'), '{"os_crypt":{}}');
  return profile;
}

// 1) v10 value round-trip alag keys: A se band, B se nahi khulta, A se khulta
const encA = core.encryptCookieValueV10('secret-value', keyA);
ok('key B se value nahi khulti', core.decryptCookieValueV10(encA, keyB) === null);
ok('key A se value khulti hai', core.decryptCookieValueV10(encA, keyA) === 'secret-value');
const encB = core.encryptCookieValueV10('secret-value', keyB);
ok('key B par dobara band hoti hai', core.decryptCookieValueV10(encB, keyB) === 'secret-value');

// 2) Export rows (enc values) -> plain, expires conversion
const profile = makeProfile('p1');
const rows = [{
  domain: '.facebook.com', name: 'c_user', value: '', path: '/',
  expires_utc: (1893456000 + 11644473600) * 1000000, secure: 1, httpOnly: 1,
  enc: encA.toString('base64'),
}, {
  domain: '.facebook.com', name: 'bad', value: '', path: '/',
  expires_utc: 0, secure: 0, httpOnly: 0,
  enc: core.encryptCookieValueV10('x', keyB).toString('base64'),
}];
const plain = core.exportPlainCookies(profile, { rows, key: keyA });
ok('export sirf khulne wali cookie', plain.length === 1 && plain[0].name === 'c_user');
ok('expires unix seconds', plain[0].expires === 1893456000);
ok('secure/httpOnly barkarar', plain[0].secure === true && plain[0].httpOnly === true);

// 3) Harvest plain ke saath -> blob has_plain, doosri key se plain wapas
const savedAt = core.harvestProfileSession(profile, syncKey, plain);
const blob = core.readSessionEnc(profile.id);
ok('blob v2 has_plain', blob.v === 2 && blob.has_plain === true && savedAt > 0);
const back = core.plainCookiesFromBlob(profile, syncKey);
ok('blob se plain cookies wapas', back.length === 1 && back[0].name === 'c_user');
ok('plainNeedsApply pehle true', core.plainNeedsApply(profile) === true);
core.markPlainApplied(profile.id, blob.saved_at, syncKey);
ok('apply ke baad plainNeedsApply false', core.plainNeedsApply(profile) === false);

// 4) Restore plain blob: Cookies/Local State overwrite nahi hoti
const p2 = makeProfile('p2');
const cookiesFile = path.join(core.PROFILES_DIR, 'p2', 'Default', 'Network', 'Cookies');
fs.writeFileSync(cookiesFile, 'TARGET-PC-DB');
core.harvestProfileSession(p2, syncKey, plain);
fs.writeFileSync(cookiesFile, 'TARGET-PC-DB');
const restored = core.restoreProfileSession(p2, syncKey);
ok('restore plainCookies deta hai', restored && restored.plainCookies.length === 1);
ok('target Cookies DB overwrite nahi hui', fs.readFileSync(cookiesFile, 'utf8') === 'TARGET-PC-DB');

// 5) Purana file-only blob upgrade plan mein aata hai
const p3 = makeProfile('p3');
// export mumkin banane ke liye inject nahi ho sakta plan mein; is liye
// rows/key wali asal export sirf Windows par hai. Yahan plan ka meta
// wala hissa check karo: has_plain true ho to upgrade nahi banta.
let plan = core.planMissingSessionUploads([p3],
  { p3: { saved_at: Date.now() + 100000, has_plain: true } }, new Set(), syncKey);
ok('has_plain server blob dobara plan nahi', plan.length === 0);

// 6) Running / logout / missing skip
const pRun = makeProfile('prun');
const pOut = makeProfile('pout', { logged_out_at: Date.now() + 100000 });
const pMiss = { id: 'pmiss', name: 'pmiss' };
plan = core.planMissingSessionUploads([pRun, pOut, pMiss], {}, new Set(['prun']), syncKey);
ok('running/logout/missing sab skip', plan.length === 0, JSON.stringify(plan.map((x) => x.profile.id)));

// 7) Wiring: main import/export pipe + sync has_plain
const main = fs.readFileSync(new URL('../src/main/main.js', import.meta.url), 'utf8');
ok('CDP Storage.setCookies import', main.includes("Storage.setCookies"));
ok('CDP Storage.getCookies export', main.includes("Storage.getCookies"));
ok('syncUp has_plain bhejta hai', main.includes('has_plain: Boolean(blob.has_plain)'));
ok('open par plain import', main.includes('importPlainCookiesViaPipe(profile, child, plainToImport)'));
ok('close par plain export', main.includes('exportPlainCookiesViaPipe(profile'));

// 8) Regression 2.2.15: PowerShell $null vfs khaali string banta tha,
//    sqlite "no such vfs:" par hamesha fail, has_plain kabhi bana hi nahi.
const coreSrc = fs.readFileSync(new URL('../src/main/core.js', import.meta.url), 'utf8');
ok('sqlite vfs IntPtr hai, $null nahi', coreSrc.includes('int flags, IntPtr vfs') && coreSrc.includes('[IntPtr]::Zero) -ne 0') && !coreSrc.includes(', 1, $null)'));
ok('locked Cookies copy se parhti hai', coreSrc.includes("orbit-cookies-") && coreSrc.includes("'-wal','-shm'"));

// 9) Tayyar file-only blob sirf upload nahi, plain upgrade harvest banta hai
const p4 = makeProfile('p4');
core.harvestProfileSession(p4, syncKey, []); // file-only blob
plan = core.planMissingSessionUploads([p4],
  { p4: { saved_at: 1, has_plain: false } }, new Set(), syncKey,
  () => [{ name: 'c_user', value: 'x', domain: '.facebook.com', path: '/' }]);
ok('file-only tayyar blob upgrade harvest', plan.length === 1 && plan[0].action === 'harvest' && plan[0].plainCookies.length === 1);

// 10) Server plain hai, is PC par apply nahi hua: khaali local upload nahi
const p5 = makeProfile('p5');
plan = core.planMissingSessionUploads([p5],
  { p5: { saved_at: Date.now() + 100000, has_plain: true } }, new Set(), syncKey,
  () => [{ name: 'datr', value: 'x', domain: '.facebook.com', path: '/' }]);
ok('server plain downgrade nahi hota', plan.length === 0);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
