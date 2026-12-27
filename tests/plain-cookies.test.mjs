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
ok('blob v3 has_plain', blob.v === 3 && blob.has_plain === true && savedAt > 0);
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
  { p3: { saved_at: Date.now() + 100000, has_plain: true, v: 3 } }, new Set(), syncKey);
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
  { p5: { saved_at: Date.now() + 100000, has_plain: true, v: 3 } }, new Set(), syncKey,
  () => [{ name: 'datr', value: 'x', domain: '.facebook.com', path: '/' }]);
ok('server plain downgrade nahi hota', plan.length === 0);


// 11) Regression 2.2.16: Chromium plaintext par SHA256(host) prefix hota hai.
//     Prefix value mein reh jaye to login kharab, sync 50/50 phir bhi fail.
const encPrefix = core.encryptCookieValueV10('12345678901234', keyA, '.facebook.com');
ok('prefix strip karke asal value', core.decryptCookieValueV10(encPrefix, keyA, '.facebook.com') === '12345678901234');
const plainPrefix = core.exportPlainCookies(profile, { key: keyA, rows: [{
  domain: '.facebook.com', name: 'c_user', value: '', path: '/',
  expires_utc: 0, secure: 1, httpOnly: 1, enc: encPrefix.toString('base64'),
}]});
ok('export prefix-free c_user', plainPrefix.length === 1 && plainPrefix[0].value === '12345678901234');
ok('kharab control-char cookie normalize mein drop',
  core.normalizePlainCookies([{ name: 'c_user', value: 'a\u0001b', domain: '.facebook.com' }]).length === 0);

// 12) Purana v2 has_plain blob upgrade harvest banta hai, v3 nahi
const p6 = makeProfile('p6');
core.harvestProfileSession(p6, syncKey, plain);
const blob6 = core.readSessionEnc(p6.id);
const fs6 = fs; const encPath6 = core.sessionEncPath(p6.id);
fs6.writeFileSync(encPath6, JSON.stringify({ ...blob6, v: 2 }));
plan = core.planMissingSessionUploads([p6],
  { p6: { saved_at: blob6.saved_at, has_plain: true, v: 2 } }, new Set(), syncKey,
  () => plain);
ok('v2 kharab blob upgrade harvest', plan.length === 1 && plan[0].action === 'harvest');
plan = core.planMissingSessionUploads([p6],
  { p6: { saved_at: Date.now() + 100000, has_plain: true, v: 3 } }, new Set(), syncKey,
  () => plain);
ok('v3 server blob downgrade nahi', plan.length === 0);

// 13) Khaali plain purani login session overwrite nahi karti
const before13 = core.readSessionEnc(profile.id);
core.harvestProfileSession(profile, syncKey, []);
ok('khaali harvest se blob mehfooz', core.readSessionEnc(profile.id).saved_at === before13.saved_at);


// 14) Raw tareeqa: CDP Network fallback + 15s fresh cookie cache
ok('CDP Network.setCookies fallback', main.includes('Network.setCookies'));
ok('CDP Network.getAllCookies fallback', main.includes('Network.getAllCookies'));
ok('har 15 second cookie cache', main.includes('setInterval(tick, 15000)'));
ok('band honay par cached plain harvest', main.includes('cached ? cached.plain : undefined'));

// 15) Regression 2.2.18: login-page cookies asal login session na mitayein
const p7 = makeProfile('p7');
core.harvestProfileSession(p7, syncKey, plain); // c_user wali session
const blob7 = core.readSessionEnc(p7.id);
core.harvestProfileSession(p7, syncKey,
  [{ name: 'datr', value: 'x', domain: '.facebook.com', path: '/' }]);
ok('login-less harvest se c_user blob mehfooz',
  core.readSessionEnc(p7.id).saved_at === blob7.saved_at &&
  core.plainCookiesFromBlob(p7, syncKey).some((c) => c.name === 'c_user'));
ok('shouldPreserveLoginSession guard',
  core.shouldPreserveLoginSession(plain, [{ name: 'datr', value: 'x' }], 0, 100) === true &&
  core.shouldPreserveLoginSession(plain, plain, 0, 100) === false &&
  core.shouldPreserveLoginSession(plain, [], 200, 100) === false);

// 16) __Host- cookie CDP param: domain nahi, url+secure; expired drop
const cdp = core.toCdpCookieParams([
  { name: '__Host-sess', value: 'v', domain: '.example.com', path: '/x' },
  { name: '__Secure-sess', value: 'v', domain: '.example.com', path: '/' },
  { name: 'old', value: 'v', domain: '.example.com', path: '/', expires: 1000 },
]);
ok('__Host- url param, domain nahi',
  cdp[0].url === 'https://example.com/' && !('domain' in cdp[0]) && cdp[0].secure === true && cdp[0].path === '/');
ok('__Secure- secure lazmi', cdp[1].secure === true);
ok('expired cookie drop', cdp.length === 2);

// 17) Local plain v3, server purana format naya timestamp: upload plan
//     (sync 49/50 par phansna band)
const p8 = makeProfile('p8');
const blob8 = (() => { core.harvestProfileSession(p8, syncKey, plain); return core.readSessionEnc(p8.id); })();
plan = core.planMissingSessionUploads([p8],
  { p8: { saved_at: blob8.saved_at + 100000, has_plain: true, v: 2 } }, new Set(), syncKey, () => plain);
ok('purana-format server par plain upload plan',
  plan.length === 1 && plan[0].action === 'upload', JSON.stringify(plan.map((x) => x.action)));

// 18) Wiring: har open inject, blank-first, pehla chunk aik-aik fallback
ok('har open plain inject (marker bharosa nahi)', main.includes('Har open par inject karo'));
ok('blank-first phir navigate', main.includes("plainToImport.length ? 'about:blank'") && main.includes('navigateViaPipe(profile, child, launch.startUrl)'));
ok('chunk fail par aik-aik setCookies', main.includes('for (const c of chunk) await conn.send'));
ok('syncUp purana format downgrade nahi', main.includes('serverPlainV3 && !localPlainV3'));

// 19) Recovery: login-less blob, local Cookies mein c_user -> harvest plan
const p9 = makeProfile('p9');
core.harvestProfileSession(p9, syncKey,
  [{ name: 'datr', value: 'x', domain: '.facebook.com', path: '/' }]);
const blob9 = core.readSessionEnc(p9.id);
plan = core.planMissingSessionUploads([p9],
  { p9: { saved_at: blob9.saved_at + 100000, has_plain: true, v: 3 } }, new Set(), syncKey, () => plain);
ok('login-less blob local c_user se recover plan',
  plan.length === 1 && plan[0].action === 'harvest');
plan = core.planMissingSessionUploads([p9],
  { p9: { saved_at: blob9.saved_at + 100000, has_plain: true, v: 3 } }, new Set(), syncKey,
  () => [{ name: 'datr', value: 'x', domain: '.facebook.com', path: '/' }]);
ok('local bhi login-less to plan nahi', plan.length === 0);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
