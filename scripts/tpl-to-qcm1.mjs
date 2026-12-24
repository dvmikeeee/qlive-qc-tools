#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { readQcModel } from '../server/lib/qc-models.js';

const args = process.argv.slice(2);
const input = args[0];
if(!input){ console.error('Usage: node scripts/tpl-to-qcm1.mjs <file.tpl|modelName> [--out out.qcm1]'); process.exit(1); }
const outIdx = args.indexOf('--out');
const out = outIdx>=0 ? args[outIdx+1] : null;

const name = path.basename(input).replace(/\.tpl$/i,'');
const qcm1 = await readQcModel(name, {});
if(out){
  await fs.mkdir(path.dirname(out), {recursive:true});
  await fs.writeFile(out, qcm1);
  console.log(JSON.stringify({ok:true, name, out}));
} else {
  process.stdout.write(Buffer.from(qcm1));
}
