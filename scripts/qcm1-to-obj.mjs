#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

function readQcm1(file){
  const buf = fs.readFileSync(file);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = String.fromCharCode(dv.getUint8(0),dv.getUint8(1),dv.getUint8(2),dv.getUint8(3));
  if(magic !== 'QCM1') throw new Error('Not QCM1: '+file);
  const metaLen = dv.getUint32(4,true);
  const indexCount = dv.getUint32(8,true);
  const vertexCount = dv.getUint32(12,true);
  const meta = JSON.parse(buf.slice(16,16+metaLen).toString('utf8'));
  let off = 16 + metaLen;
  const rawPos = new Int16Array(buf.buffer.slice(buf.byteOffset+off, buf.byteOffset+off+vertexCount*6)); off += vertexCount*6;
  const rawUv  = new Int16Array(buf.buffer.slice(buf.byteOffset+off, buf.byteOffset+off+vertexCount*4)); off += vertexCount*4;
  const indices = new Uint32Array(buf.buffer.slice(buf.byteOffset+off, buf.byteOffset+off+indexCount*4));
  const scale = meta.scale || 1/512;
  const pos = new Float32Array(vertexCount*3);
  for(let i=0;i<pos.length;i++) pos[i]=rawPos[i]*scale;
  const uv = new Float32Array(vertexCount*2);
  for(let i=0;i<vertexCount;i++){ uv[i*2]=rawUv[i*2]/32767; uv[i*2+1]=1-rawUv[i*2+1]/32767; }
  return {meta,pos,uv,indices,vertexCount,indexCount};
}

const args=process.argv.slice(2);
const input=args[0];
if(!input) { console.error('Usage: qcm1-to-obj.mjs <input.qcm1> --out <file.obj>'); process.exit(1); }
const get=(k)=>{ const i=args.indexOf(k); return i>=0?args[i+1]:null; };
const out=get('--out') || input.replace(/\.qcm1$/i,'.obj');
const q=readQcm1(input);
const name=(q.meta.name||path.basename(input).replace(/\.qcm1$/i,'')).replace(/[^A-Za-z0-9_.-]/g,'_');
let obj=`# qcm1-to-obj\n# source: ${path.basename(input)}\no ${name}\n`;
for(let i=0;i<q.vertexCount;i++) obj+=`v ${q.pos[i*3]} ${q.pos[i*3+1]} ${q.pos[i*3+2]}\n`;
for(let i=0;i<q.vertexCount;i++) obj+=`vt ${q.uv[i*2]} ${q.uv[i*2+1]}\n`;
const subs=(q.meta.submeshes&&q.meta.submeshes.length)?q.meta.submeshes:[{vOff:0,vCount:q.vertexCount,iOff:0,iCount:q.indexCount,texture:name}];
for(const sm of subs){
  obj+=`g ${(sm.texture||sm.material||name).replace(/[^A-Za-z0-9_.-]/g,'_')}\n`;
  for(let i=0;i<sm.iCount;i+=3){
    const a=q.indices[sm.iOff+i]+1; const b=q.indices[sm.iOff+i+1]+1; const c=q.indices[sm.iOff+i+2]+1;
    if(a>0&&b>0&&c>0) obj+=`f ${a}/${a} ${b}/${b} ${c}/${c}\n`;
  }
}
fs.mkdirSync(path.dirname(out),{recursive:true});
fs.writeFileSync(out,obj);
console.log(JSON.stringify({ok:true,out,verts:q.vertexCount,tris:q.indexCount/3}));