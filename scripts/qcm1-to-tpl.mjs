#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

function readQcm1(file){
  const buf = fs.readFileSync(file);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if(String.fromCharCode(dv.getUint8(0),dv.getUint8(1),dv.getUint8(2),dv.getUint8(3))!=='QCM1') throw new Error('Not QCM1');
  const metaLen=dv.getUint32(4,true), indexCount=dv.getUint32(8,true), vertexCount=dv.getUint32(12,true);
  const meta=JSON.parse(buf.slice(16,16+metaLen).toString('utf8'));
  let off=16+metaLen;
  const rawPos=new Int16Array(buf.buffer.slice(buf.byteOffset+off,buf.byteOffset+off+vertexCount*6)); off+=vertexCount*6;
  const rawUv=new Int16Array(buf.buffer.slice(buf.byteOffset+off,buf.byteOffset+off+vertexCount*4)); off+=vertexCount*4;
  const indices=new Uint32Array(buf.buffer.slice(buf.byteOffset+off,buf.byteOffset+off+indexCount*4));
  return {meta,rawPos,rawUv,indices,vertexCount,indexCount};
}

const args=process.argv.slice(2);
const input=args[0];
const get=(k)=>{ const i=args.indexOf(k); return i>=0?args[i+1]:null; };
if(!input){ console.error('Usage: qcm1-to-tpl.mjs <input.qcm1> --out <file.tpl> [--template <original.tpl>]'); process.exit(1); }
const out=get('--out') || input.replace(/\.qcm1$/i,'.tpl');
const template=get('--template') || get('--source-tpl') || '';

const q=readQcm1(input);
fs.mkdirSync(path.dirname(path.resolve(out)),{recursive:true});

if(template && fs.existsSync(template)){
  // Best-effort: preserve original TPL as base and emit sidecar manifest (binary TPL writer is incomplete).
  fs.copyFileSync(template, out);
  const manifest = {
    mode:'template-copy+manifest',
    template:path.resolve(template),
    sourceQcm1:path.resolve(input),
    name:q.meta.name,
    vertexCount:q.vertexCount,
    indexCount:q.indexCount,
    submeshes:q.meta.submeshes||[],
    note:'Original TPL preserved. Full binary geometry patch-back requires complete OGM1/TPL writer.'
  };
  fs.writeFileSync(out+'.manifest.json', JSON.stringify(manifest,null,2));
  console.log(JSON.stringify({ok:true,mode:manifest.mode,out,manifest:out+'.manifest.json'}));
  process.exit(0);
}

// No template: emit QC package manifest only (safe fallback)
const manifest = {
  mode:'manifest-only',
  sourceQcm1:path.resolve(input),
  name:q.meta.name,
  vertexCount:q.vertexCount,
  indexCount:q.indexCount,
  submeshes:q.meta.submeshes||[],
  note:'No original TPL template provided. Binary .tpl not generated to avoid invalid container.'
};
fs.writeFileSync(out+'.manifest.json', JSON.stringify(manifest,null,2));
console.log(JSON.stringify({ok:false,mode:manifest.mode,outManifest:out+'.manifest.json',error:'template required for safe TPL output'}));
process.exit(2);