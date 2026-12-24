#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const args=process.argv.slice(2);
const input=args[0];
const get=(k)=>{ const i=args.indexOf(k); return i>=0?args[i+1]:null; };
if(!input){ console.error('Usage: qcm1-to-qc-package.mjs <input.qcm1> --out <dir> [--name x] [--source-tpl path]'); process.exit(1); }
const name=get('--name') || path.basename(input).replace(/\.qcm1$/i,'');
const outBase=get('--out') || path.dirname(input);
const sourceTpl=get('--source-tpl') || '';
const dir=path.join(outBase,name);
fs.mkdirSync(dir,{recursive:true});

// copy source qcm1
const qcm1Path=path.join(dir,name+'.qcm1');
fs.copyFileSync(input,qcm1Path);
const buf=fs.readFileSync(qcm1Path);
const dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
const metaLen=dv.getUint32(4,true);
const indexCount=dv.getUint32(8,true);
const vertexCount=dv.getUint32(12,true);
const meta=JSON.parse(buf.slice(16,16+metaLen).toString('utf8'));

// md3
try{ execSync(`node scripts/save-qcm1-as-ql.mjs "${qcm1Path}" --name "${name}" --out "${outBase}"`,{stdio:'pipe'}); }catch(e){ /* keep going */ }
// obj
try{ execSync(`node scripts/qcm1-to-obj.mjs "${qcm1Path}" --out "${path.join(dir,name+'.obj')}"`,{stdio:'pipe'}); }catch(e){}

// textures
const texSrc='dist/qlivers-host0/qc/textures';
const tdir=path.join(dir,'textures'); fs.mkdirSync(tdir,{recursive:true});
const texs=[...new Set((meta.submeshes||[]).map(s=>s.texture||s.material).filter(Boolean))];
const copied=[];
for(const t of texs){ const src=path.join(texSrc,t+'.png'); if(fs.existsSync(src)){ fs.copyFileSync(src,path.join(tdir,t+'.png')); copied.push(t+'.png'); } }

// manifest
const manifest={
  name,
  sourceTpl: sourceTpl || meta.sourceTpl || '',
  sourcePath: sourceTpl || meta.sourcePath || '',
  qcm1: name+'.qcm1',
  md3: name+'.md3',
  obj: name+'.obj',
  blend: name+'.blend',
  skin: name+'.skin',
  textures: copied,
  vertexCount, indexCount,
  submeshes: (meta.submeshes||[]).map((sm,i)=>({
    index:i, texture:sm.texture||null, material:sm.material||null,
    vOff:sm.vOff, vCount:sm.vCount, iOff:sm.iOff, iCount:sm.iCount,
    shaderPath: (sm.texture||sm.material) ? `models/weapons/${name}/${sm.texture||sm.material}` : null
  })),
  notes: 'QC package export. Keep manifest.json for original paths/dependencies.'
};
fs.writeFileSync(path.join(dir,'manifest.json'), JSON.stringify(manifest,null,2));
console.log(JSON.stringify({ok:true,dir,manifest:path.join(dir,'manifest.json')}));