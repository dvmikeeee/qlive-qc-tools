#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

function usage(){
  console.log('Usage: node scripts/qcm1-to-md3.mjs <input.qcm1|dir> [--out <dir>] [--textures <dir>]');
  console.log('Converts QCM1 to Quake Live MD3 + .skin + textures (QL shader paths).');
}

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
  return {meta,pos,uv,indices,vertexCount,indexCount,scale};
}

function encodeNormal(nx,ny,nz){
  const len=Math.hypot(nx,ny,nz)||1; nx/=len; ny/=len; nz/=len;
  const lat=Math.atan2(ny,nx)*255/(2*Math.PI);
  const lng=Math.acos(Math.max(-1,Math.min(1,nz)))*255/(2*Math.PI);
  return ((Math.round(lat)&0xff) | ((Math.round(lng)&0xff)<<8));
}
function computeNormals(pos, indices){
  const normals=new Float32Array(pos.length);
  for(let i=0;i<indices.length;i+=3){
    const a=indices[i]*3,b=indices[i+1]*3,c=indices[i+2]*3;
    const ax=pos[a],ay=pos[a+1],az=pos[a+2];
    const bx=pos[b],by=pos[b+1],bz=pos[b+2];
    const cx=pos[c],cy=pos[c+1],cz=pos[c+2];
    const ux=bx-ax,uy=by-ay,uz=bz-az, vx=cx-ax,vy=cy-ay,vz=cz-az;
    const nx=uy*vz-uz*vy, ny=uz*vx-ux*vz, nz=ux*vy-uy*vx;
    for(const idx of [a,b,c]){ normals[idx]+=nx; normals[idx+1]+=ny; normals[idx+2]+=nz; }
  }
  for(let i=0;i<normals.length;i+=3){ const l=Math.hypot(normals[i],normals[i+1],normals[i+2])||1; normals[i]/=l; normals[i+1]/=l; normals[i+2]/=l; }
  return normals;
}
function weldSurface(pos, uv, idx){
  const map=new Map();
  const remap=new Uint32Array(idx.length);
  const newPos=[]; const newUv=[];
  for(let i2=0;i2<idx.length;i2++){
    const vi=idx[i2];
    const x=Math.round(pos[vi*3]*64), y=Math.round(pos[vi*3+1]*64), z=Math.round(pos[vi*3+2]*64);
    const u=Math.round((uv[vi*2]||0)*32767), v=Math.round((uv[vi*2+1]||0)*32767);
    const key=x+','+y+','+z+','+u+','+v;
    let ni=map.get(key);
    if(ni===undefined){ ni=(newPos.length/3)|0; map.set(key,ni); newPos.push(pos[vi*3],pos[vi*3+1],pos[vi*3+2]); newUv.push(uv[vi*2]||0,uv[vi*2+1]||0); }
    remap[i2]=ni;
  }
  return {pos:new Float32Array(newPos), uv:new Float32Array(newUv), idx:remap};
}
function writeName(buf, off, name, len=64){ const ss=String(name); if(ss.length>len-1) throw new Error(`MD3 name too long (${ss.length}>${len-1}): ${ss}`); Buffer.from(ss,'latin1').copy(buf,off); }
function shaderNameFor(tex, used){ const clean=String(tex||'mat').replace(/[^A-Za-z0-9_.-]/g,'_'); let n=`t/${clean}`; if(n.length<=43 && !used.has(n)){ used.add(n); return n; } let h=2166136261; for(let i=0;i<clean.length;i++){ h^=clean.charCodeAt(i); h=Math.imul(h,16777619);} const suf=(h>>>0).toString(36).slice(0,6); const maxTex=43-2-1-suf.length; n=`t/${clean.slice(0,Math.max(1,maxTex))}_${suf}`; if(n.length>43) n=n.slice(0,43); let i=0; const base=n; while(used.has(n)){ n=(base.slice(0,42)+i.toString(36)).slice(0,43); i++; } used.add(n); return n; }

function writeTgaFromPng(pngBuf){
  // minimal PNG->TGA: decode via no deps not possible; caller should pass raw RGBA if available.
  return null;
}

function buildMd3(name, q, opts={}){
  const submeshes = (q.meta.submeshes && q.meta.submeshes.length)
    ? q.meta.submeshes
    : [{texture:name, material:name, vOff:0, vCount:q.vertexCount, iOff:0, iCount:q.indexCount}];
  const usedShaderNames = new Set();
  const texToShader = new Map();
  const usedTextures = new Set();
  const surfaces = [];
  for(const sm of submeshes){
    const tex = sm.texture || sm.material || name;
    usedTextures.add(tex);
    const vCount = sm.vCount;
    const iCount = sm.iCount - (sm.iCount%3);
    if(vCount<=0 || iCount<=0) continue;
    const sPos = new Float32Array(vCount*3);
    const sUv  = new Float32Array(vCount*2);
    for(let i=0;i<vCount;i++){
      const src = sm.vOff+i;
      sPos[i*3]=q.pos[src*3]; sPos[i*3+1]=q.pos[src*3+1]; sPos[i*3+2]=q.pos[src*3+2];
      sUv[i*2]=q.uv[src*2]??0; sUv[i*2+1]=q.uv[src*2+1]??0;
    }
    const sIdx = new Uint32Array(iCount);
    for(let i=0;i<iCount;i++){
      const g = q.indices[sm.iOff+i] - sm.vOff;
      sIdx[i] = (g>=0 && g<vCount) ? g : 0;
    }
    const welded = weldSurface(sPos, sUv, sIdx);
    const wPos=welded.pos, wUv=welded.uv, wIdx=welded.idx;
    const normals = computeNormals(wPos,wIdx);
    if(!texToShader.has(tex)) texToShader.set(tex, shaderNameFor(tex, usedShaderNames));
    surfaces.push({shaderName:texToShader.get(tex), tex, sPos:wPos, sUv:wUv, sIdx:wIdx, normals, vCount:(wPos.length/3)|0, iCount:wIdx.length});
  }
  if(!surfaces.length) throw new Error('no surfaces: '+name);

  let minX=Infinity,minY=Infinity,minZ=Infinity,maxX=-Infinity,maxY=-Infinity,maxZ=-Infinity;
  for(const s of surfaces) for(let i=0;i<s.sPos.length;i+=3){ const x=s.sPos[i],y=s.sPos[i+1],z=s.sPos[i+2]; if(x<minX)minX=x; if(y<minY)minY=y; if(z<minZ)minZ=z; if(x>maxX)maxX=x; if(y>maxY)maxY=y; if(z>maxZ)maxZ=z; }
  if(!Number.isFinite(minX)){minX=minY=minZ=maxX=maxY=maxZ=0;}

  const numFrames=1, numTags=2, numSurfaces=surfaces.length;
  const headerSize=108, frameSize=56*numFrames, tagsSize=112*numTags*numFrames;
  const ofsSurfaces=headerSize+frameSize+tagsSize;

  const surfaceBuffers = surfaces.map((s)=>{
    const shadersSize=68*1, trisSize=12*(s.iCount/3), stSize=8*s.vCount, xyzSize=8*s.vCount;
    const ofsShaders=108, ofsTriangles=ofsShaders+shadersSize, ofsSt=ofsTriangles+trisSize, ofsXyzNormal=ofsSt+stSize, ofsEnd=ofsXyzNormal+xyzSize;
    const b=Buffer.alloc(ofsEnd);
    b.write('IDP3',0,4,'ascii');
    writeName(b,4,s.shaderName);
    b.writeInt32LE(0,68);
    b.writeInt32LE(numFrames,72);
    b.writeInt32LE(1,76);
    b.writeInt32LE(s.vCount,80);
    b.writeInt32LE(s.iCount/3,84);
    b.writeInt32LE(ofsTriangles,88);
    b.writeInt32LE(ofsShaders,92);
    b.writeInt32LE(ofsSt,96);
    b.writeInt32LE(ofsXyzNormal,100);
    b.writeInt32LE(ofsEnd,104);
    writeName(b,ofsShaders,s.shaderName);
    b.writeInt32LE(0,ofsShaders+64);
    for(let i=0;i<s.iCount;i++) b.writeInt32LE(s.sIdx[i], ofsTriangles+i*4);
    for(let i=0;i<s.vCount;i++){ b.writeFloatLE(s.sUv[i*2], ofsSt+i*8); b.writeFloatLE(s.sUv[i*2+1], ofsSt+i*8+4); }
    for(let i=0;i<s.vCount;i++){
      const o=ofsXyzNormal+i*8;
      b.writeInt16LE(Math.max(-32768,Math.min(32767,Math.round(s.sPos[i*3]*64))), o);
      b.writeInt16LE(Math.max(-32768,Math.min(32767,Math.round(s.sPos[i*3+1]*64))), o+2);
      b.writeInt16LE(Math.max(-32768,Math.min(32767,Math.round(s.sPos[i*3+2]*64))), o+4);
      b.writeUInt16LE(encodeNormal(s.normals[i*3],s.normals[i*3+1],s.normals[i*3+2]), o+6);
    }
    return b;
  });

  let totalSurfacesSize=0; for(const b of surfaceBuffers) totalSurfacesSize+=b.length;
  const ofsEof=ofsSurfaces+totalSurfacesSize;
  const out=Buffer.alloc(ofsEof);
  out.write('IDP3',0,4,'ascii');
  out.writeInt32LE(15,4);
  writeName(out,8,name+'.md3');
  out.writeInt32LE(0,72);
  out.writeInt32LE(numFrames,76);
  out.writeInt32LE(numTags,80);
  out.writeInt32LE(numSurfaces,84);
  out.writeInt32LE(0,88);
  out.writeInt32LE(headerSize,92);
  out.writeInt32LE(headerSize+frameSize,96);
  out.writeInt32LE(ofsSurfaces,100);
  out.writeInt32LE(ofsEof,104);
  const foff=headerSize;
  out.writeFloatLE(minX,foff); out.writeFloatLE(minY,foff+4); out.writeFloatLE(minZ,foff+8);
  out.writeFloatLE(maxX,foff+12); out.writeFloatLE(maxY,foff+16); out.writeFloatLE(maxZ,foff+20);
  out.writeFloatLE((minX+maxX)/2,foff+24); out.writeFloatLE((minY+maxY)/2,foff+28); out.writeFloatLE((minZ+maxZ)/2,foff+32);
  const dx=maxX-minX,dy=maxY-minY,dz=maxZ-minZ; out.writeFloatLE(Math.sqrt(dx*dx+dy*dy+dz*dz)/2,foff+36);
  writeName(out,foff+40,'frame0',16);
  const tagsOff=headerSize+frameSize;
  function writeTag(index, tagName, origin){
    const o=tagsOff+index*112; writeName(out,o,tagName);
    out.writeFloatLE(origin[0],o+64); out.writeFloatLE(origin[1],o+68); out.writeFloatLE(origin[2],o+72);
    const a=[1,0,0, 0,1,0, 0,0,1]; for(let i=0;i<9;i++) out.writeFloatLE(a[i], o+76+i*4);
  }
  const muzzle=[maxX,(minY+maxY)/2,(minZ+maxZ)/2];
  writeTag(0,'tag_weapon',[0,0,0]); writeTag(1,'tag_flash',muzzle);
  let off2=ofsSurfaces; for(const b of surfaceBuffers){ b.copy(out,off2); off2+=b.length; }
  const skinEntries=[...texToShader.entries()].map(([tex,shaderName])=>({tex,shaderName}));
  return {buf:out, usedTextures:[...usedTextures], skinEntries};
}

function convertOne(inputFile, outDir, texDir){
  const q = readQcm1(inputFile);
  const name = q.meta.name || path.basename(inputFile).replace(/\.qcm1$/i,'');
  const r = buildMd3(name, q, {});
  fs.mkdirSync(outDir,{recursive:true});
  fs.writeFileSync(path.join(outDir, name+'.md3'), r.buf);
  fs.writeFileSync(path.join(outDir, name+'.skin'), r.skinEntries.map(e=>`${e.shaderName},textures/${e.tex}`).join('\n') + '\n');
  const texOut = path.join(outDir,'textures');
  fs.mkdirSync(texOut,{recursive:true});
  let copied=0, missing=[];
  for(const t of r.usedTextures){
    const exts=['.tga','.jpg','.jpeg','.png','.dds']; // idTech3 priority / fallback
    let src=null, ext='.png';
    if(texDir){ for(const e of exts){ const p=path.join(texDir,t+e); if(fs.existsSync(p)){ src=p; ext=e; break; } } }
    if(src){ fs.copyFileSync(src, path.join(texOut,t+ext)); copied++; }
    else missing.push(t);
  }
  return {name, usedTextures:r.usedTextures, copied, missing};
}

function main(){
  const args = process.argv.slice(2);
  if(!args.length || args.includes('--help')){
    usage(); process.exit(args.length?0:1);
  }
  const input = args[0];
  const outIdx = args.indexOf('--out');
  const outDir = outIdx>=0 ? args[outIdx+1] : path.resolve('qcm1-md3-out');
  const texIdx = args.indexOf('--textures');
  const texDir = texIdx>=0 ? args[texIdx+1] : null;

  const stat = fs.statSync(input);
  const files = stat.isDirectory() ? fs.readdirSync(input).filter(f=>/\.qcm1$/i.test(f)).map(f=>path.join(input,f)) : [input];
  let ok=0, fail=0;
  for(const f of files){
    try {
      const r = convertOne(f, outDir, texDir);
      console.log('OK', r.name, 'textures:', r.usedTextures.length, 'copied:', r.copied, r.missing.length?('missing:'+r.missing.join(',')):'');
      ok++;
    } catch(e){
      console.error('FAIL', f, e.message);
      fail++;
    }
  }
  console.log(`Done. ok=${ok} fail=${fail} out=${outDir}`);
}

main();
