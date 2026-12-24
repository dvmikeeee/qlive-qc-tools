#!/usr/bin/env node
// Best-effort TPL round-trip scaffold.
// Current mode: validates parseable structure and can copy template unchanged.
// Next: patch known OGM1 sections while preserving unknown blocks.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { parseGraph } from '../server/lib/qc-models.js';

const args=process.argv.slice(2);
const input=args[0];
const get=(k)=>{ const i=args.indexOf(k); return i>=0?args[i+1]:null; };
if(!input){ console.error('Usage: tpl-roundtrip.mjs <input.tpl> --out <out.tpl> [--report report.json]'); process.exit(1); }
const out=get('--out') || input.replace(/\.tpl$/i,'.roundtrip.tpl');
const report=get('--report');

const buf=fsSync.readFileSync(input);
const ogm=buf.indexOf('OGM1');
if(ogm<0) throw new Error('OGM1 not found');
const graph=parseGraph(buf);

const info={
  input:path.resolve(input), out:path.resolve(out),
  size:buf.length, ogmOffset:ogm,
  header:graph.header,
  buffers:(graph.buffers||[]).map((b,i)=>({i,flags:b.flags?.toString?.()??String(b.flags),size:b.size,length:b.length,start:b.start,external:!!b.external})),
  submeshes:(graph.submeshes||[]).length,
  meshes:(graph.meshes||[]).length,
  meshBounds:graph.meshBounds||null,
  mode:'copy-unchanged (safe round-trip scaffold)'
};

await fs.mkdir(path.dirname(path.resolve(out)),{recursive:true});
await fs.copyFile(input,out);
if(report){ await fs.mkdir(path.dirname(path.resolve(report)),{recursive:true}); await fs.writeFile(report, JSON.stringify(info,null,2)); }
console.log(JSON.stringify({ok:true,...info}));