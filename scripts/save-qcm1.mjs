#!/usr/bin/env node
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

function readQcm1(file){
  const buf = fsSync.readFileSync(file);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = String.fromCharCode(dv.getUint8(0),dv.getUint8(1),dv.getUint8(2),dv.getUint8(3));
  if(magic !== 'QCM1') throw new Error('Not QCM1: '+file);
  const metaLen = dv.getUint32(4,true);
  const indexCount = dv.getUint32(8,true);
  const vertexCount = dv.getUint32(12,true);
  const meta = JSON.parse(buf.slice(16,16+metaLen).toString('utf8'));
  let off = 16 + metaLen;
  const rawPos = Buffer.from(buf.buffer, buf.byteOffset+off, vertexCount*6); off += vertexCount*6;
  const rawUv  = Buffer.from(buf.buffer, buf.byteOffset+off, vertexCount*4); off += vertexCount*4;
  const indices = new Uint32Array(buf.buffer.slice(buf.byteOffset+off, buf.byteOffset+off+indexCount*4));
  return {meta, vertexCount, indexCount, rawPos, rawUv, indices, buf};
}

function buildQcm1(q, keep){
  const subs = (q.meta.submeshes||[]).filter((_,i)=>!keep || keep.includes(i));
  // remap vertices and indices into compact buffers
  const newPos = [];
  const newUv = [];
  const newIndices = [];
  const newSubs = [];
  let vBase = 0;
  for(const sm of subs){
    const vMap = new Map();
    let localCount = 0;
    const iCount = sm.iCount - (sm.iCount%3);
    for(let i=0;i<iCount;i++){
      const oldIndex = q.indices[sm.iOff+i];
      if(oldIndex < sm.vOff || oldIndex >= sm.vOff+sm.vCount) continue;
      if(!vMap.has(oldIndex)){
        vMap.set(oldIndex, localCount++);
        const src = oldIndex*2; // int16 components
        for(let k=0;k<3;k++) newPos.push(q.rawPos.readInt16LE(oldIndex*6 + k*2));
        newUv.push(q.rawUv.readInt16LE(oldIndex*4), q.rawUv.readInt16LE(oldIndex*4+2));
      }
      newIndices.push(vBase + vMap.get(oldIndex));
    }
    newSubs.push({...sm, vOff:vBase, vCount:localCount, iOff:newIndices.length - iCount, iCount:iCount});
    vBase += localCount;
  }
  const meta = {...q.meta, submeshes:newSubs};
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const out = Buffer.alloc(16 + metaBuf.length + newPos.length*2 + newUv.length*2 + newIndices.length*4);
  out.write('QCM1',0,4,'ascii');
  out.writeUInt32LE(metaBuf.length,4);
  out.writeUInt32LE(newIndices.length,8);
  out.writeUInt32LE(vBase,12);
  metaBuf.copy(out,16);
  let off=16+metaBuf.length;
  for(let i=0;i<newPos.length;i++){ out.writeInt16LE(newPos[i], off); off+=2; }
  for(let i=0;i<newUv.length;i++){ out.writeInt16LE(newUv[i], off); off+=2; }
  for(let i=0;i<newIndices.length;i++){ out.writeUInt32LE(newIndices[i], off); off+=4; }
  return out;
}

async function main(){
  const args=process.argv.slice(2);
  const input=args[0];
  const get=(k)=>{ const i=args.indexOf(k); return i>=0?args[i+1]:null; };
  const name=get('--name') || path.basename(input).replace(/\.(qcm1|tpl)$/i,'');
  const outBase=get('--out') || path.dirname(input);
  const keepRaw=get('--keep');
  const keep = keepRaw ? keepRaw.split(',').map(s=>parseInt(s,10)).filter(n=>Number.isFinite(n)) : null;
  let src=input;
  let q;
  if(input.toLowerCase().endsWith('.tpl')){
    const { readQcModel } = await import('../server/lib/qc-models.js');
    const nameTpl = input.replace(/.*[\\/]/,'').replace(/\.tpl$/i,'');
    const qcm1 = await readQcModel(nameTpl, {});
    const tmp = path.join(path.dirname(input), nameTpl + '.__tmp.qcm1');
    fsSync.writeFileSync(tmp, Buffer.from(qcm1));
    q = readQcm1(tmp); fsSync.unlinkSync(tmp);
  } else {
    q = readQcm1(src);
  }
  const outDir = path.join(outBase, name);
  await fs.mkdir(outDir,{recursive:true});
  const out = (!keep || keep.length === (q.meta.submeshes||[]).length) ? q.buf : buildQcm1(q, keep);
  await fs.writeFile(path.join(outDir, name+'.qcm1'), out);
  console.log(JSON.stringify({ok:true, outDir, model:name}));
}
main().catch(e=>{ console.error(e.message); process.exit(1); });
