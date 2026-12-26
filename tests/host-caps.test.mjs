// Host cap test: PC 3 (4 cores, 8 GB) par hardware-concurrency=8 aur
// device-memory=8 engine ko foran band kar dete thay. Dono flags host ke
// andar cap honay chahiyein. Chalao: node tests/host-caps.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-hostcaps-test-'));
process.env.ORBIT_DATA_DIR = tmp;
const require = createRequire(import.meta.url);
const core = require('../src/main/core.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL'), name, extra); };

// PC 3 jaisa host: 4 cores, 8 GB
ok('4-core host par cores 8 -> 4', core.capCores(8, 4) === 4);
ok('4-core host par cores 6 -> 4', core.capCores(6, 4) === 4);
ok('8 GB host par memory 8 -> 4', core.capDeviceMemory(8, 8) === 4);
ok('7.8 GB host (asal totalmem) par memory 8 -> 4', core.capDeviceMemory(8, 7.8) === 4);

// Bara host: requested values barkarar
ok('16-core host par cores 8 barkarar', core.capCores(8, 16) === 8);
ok('16 GB host par memory 8 barkarar', core.capDeviceMemory(8, 16) === 8);
ok('32 GB host par memory 8 barkarar', core.capDeviceMemory(8, 32) === 8);

// Chhoti requested values barkarar
ok('cores 2 barkarar (4-core host)', core.capCores(2, 4) === 2);
ok('cores 4 barkarar (4-core host)', core.capCores(4, 4) === 4);
ok('memory 4 barkarar (8 GB host)', core.capDeviceMemory(4, 8) === 4);
ok('memory 2 barkarar (8 GB host)', core.capDeviceMemory(2, 8) === 2);
ok('memory 4 barkarar (16 GB host)', core.capDeviceMemory(4, 16) === 4);

// Kinare walay host
ok('1-core host par cores 1', core.capCores(8, 1) === 1);
ok('4 GB host par memory 8 -> 2', core.capDeviceMemory(8, 4) === 2);
ok('host maloom na ho to cores kam az kam 1', core.capCores(8, 0) === 1);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
