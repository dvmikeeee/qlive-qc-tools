/**
 * Quake Champions .tpl chunk-chain geometry parser.
 *
 * This is the layout described in CHARACTER_BUILD_SPEC.md: Saber chunk chain
 * (id0/1/2/3/4) plus split-info, oscal per compressed split and materials.
 * It is used for models whose OGM1 graph does not carry oscal placement
 * (Clutch/Slash).
 */

const CHAIN_START = {
  cc_clutch: 0x3b28a,
  cc_slash: 0x3d13c,
  mm_clutch: 0x672d5,
  mm_slash: 0x322cc,
};

const FVF = {
  VERT: 1 << 0,
  VERT4: 1 << 1,
  VERT_COMPR: 1 << 3,
  WEIGHT4: 1 << 7,
  INDICES: 1 << 9,
  NORM: 1 << 10,
  NORM_COMPR: 1 << 11,
  TANG0: 1 << 12,
  TANG1: 1 << 13,
  TANG_COMPR: 1 << 17,
  COLOR0: 1 << 22,
  TEX0: 1 << 25,
  TEX1: 1 << 26,
  TEX0_COMPR: 1 << 30,
  TEX1_COMPR: 1 << 31,
  NORM_VERT4: 1 << 45,
  MASKING: 1 << 67,
  BS_INFO: 1 << 68,
  INDICES16: 1 << 70,
};

function u16(b, o) { return b.readUInt16LE(o); }
function i16(b, o) { return b.readInt16LE(o); }
function u32(b, o) { return b.readUInt32LE(o); }
function f32(b, o) { return b.readFloatLE(o); }

function readSubchunks(buf, start, end) {
  const out = [];
  let p = start;
  while (p + 6 <= end) {
    const id = u16(buf, p);
    const subEnd = u32(buf, p + 2);
    if (subEnd <= p + 6 || subEnd > end) break;
    out.push({ id, start: p + 6, end: subEnd });
    p = subEnd;
  }
  return out;
}

function findChain(buf, name) {
  const known = CHAIN_START[name.toLowerCase()];
  if (known && known + 8 < buf.length) {
    const chunks = readSubchunks(buf, known, buf.length);
    if (chunks.length >= 4) return chunks;
  }

  // Generic scan: chain may have no trailing 0xFFFF (VI/OGM1 variants).
  // Require the structural tables, not the terminator.
  let best = null;
  for (let p = 0; p + 8 < buf.length; p += 1) {
    if (buf.readUInt16LE(p) !== 0) continue;
    const firstEnd = buf.readUInt32LE(p + 2);
    if (firstEnd <= p + 6 || firstEnd > buf.length) continue;
    const chunks = readSubchunks(buf, p, buf.length);
    if (chunks.length < 5) continue;
    const has = (id) => chunks.some((c) => c.id === id);
    if (!has(1) || !has(2) || !has(3) || !has(4)) continue;
    if (!chunks.some((c) => c.id === 4 && c.end - c.start > 1000)) continue;
    const score = chunks.length * 1e12 +
      chunks.reduce((sum, c) => sum + (c.id === 4 ? c.end - c.start : 0), 0);
    if (!best || score > best.score) best = { score, chunks };
  }
  return best ? best.chunks : null;
}

function fvfBits(buf, start) {
  const n = u16(buf, start);
  const bits = [];
  for (let i = 0; i < 72; i += 1) {
    const byte = buf[start + 2 + Math.floor(i / 8)];
    if (byte == null) break;
    bits[i] = (byte >> (i % 8)) & 1;
  }
  return bits;
}

function hasFvf(bits, mask) {
  const bit = Math.log2(mask);
  return Number.isInteger(bit) && bits[bit] === 1;
}

function uvLayout(bits, stride) {
  const compressed = hasFvf(bits, FVF.TEX0_COMPR);
  const bytes = compressed ? 4 : 8;
  let offset = 0;
  for (let i = 0; i < 5; i += 1) if (bits[12 + i]) offset += bits[17] ? 4 : 16;
  // COLOR0..2; bits 25/26 are TEX0/TEX1, not colors.
  for (let i = 0; i < 3; i += 1) if (bits[22 + i]) offset += 4;
  if (bits[68]) offset += 2;
  if (offset + bytes > stride) offset = Math.max(0, stride - bytes);
  return { compressed, bytes, offset };
}

function readValue(buf, p, type, strings) {
  switch (type) {
    case 1: return { p: p + 4, v: buf.readInt32LE(p) };
    case 2: return { p: p + 4, v: f32(buf, p) };
    case 3: return { p: p + 1, v: Boolean(buf[p]) };
    case 4: {
      const n = u32(buf, p);
      const s = buf.subarray(p + 4, p + 4 + n).toString('latin1');
      strings.push(s);
      return { p: p + 4 + n, v: s };
    }
    case 5: return { p: p + 8, v: Number(buf.readBigInt64LE(p)) };
    case 6: {
      const n = u32(buf, p);
      let q = p + 4;
      for (let i = 0; i < n; i += 1) {
        const t = u32(buf, q);
        q = readValue(buf, q + 4, t, strings).p;
      }
      return { p: q, v: null };
    }
    case 7: {
      const n = u32(buf, p);
      let q = p + 4;
      for (let i = 0; i < n; i += 1) {
        const nameLen = u32(buf, q);
        const key = buf.subarray(q + 4, q + 4 + nameLen).toString('latin1');
        q += 4 + nameLen;
        const t = u32(buf, q);
        q = readValue(buf, q + 4, t, strings).p;
        if (!key) break;
      }
      return { p: q, v: null };
    }
    default:
      return { p, v: null };
  }
}

function parseMaterials(buf, start, end, count) {
  const out = [];
  let p = start;
  for (let i = 0; i < count && p + 6 <= end; i += 1) {
    const owner = u16(buf, p);
    p += 2;
    const props = u32(buf, p);
    p += 4;
    const strings = [];
    for (let k = 0; k < props && p + 8 <= end; k += 1) {
      const keyLen = u32(buf, p);
      p += 4 + keyLen;
      const type = u32(buf, p);
      p += 4;
      const r = readValue(buf, p, type, strings);
      p = r.p;
      if (p > end) break;
    }
    const bad = new Set(['', 'default', 'none', 'common', 'red']);
    const materialName = strings.find((s) => s && !s.startsWith('#') && !bad.has(s.toLowerCase())) || '';
    const texture = materialName;
    out.push({ owner, texture, materialName });
  }
  return out;
}

function splitPart(texture) {
  const m = /_(head|hair|torso|body|chest|legs?|arms?|hands?|shoulders?)(?:_|$)/i.exec(texture || '');
  if (!m) return '';
  return m[1].toLowerCase().replace(/s$/, '');
}

function splitOutfit(texture) {
  const text = String(texture || '');
  const m = /_(head|hair|torso|body|chest|legs?|arms?|hands?|shoulders?|beard|fur|tail|wings|eye|eyelash|helmet|mask|vi)(?:_[a-z0-9]+)*$/i.exec(text);
  return m ? text.slice(0, m.index) : '';
}

export function buildChainModel(buf, dataBuf, name) {
  const chunks = findChain(buf, name);
  if (!chunks) throw new Error('chunk chain not found');
  const byId = new Map();
  for (const c of chunks) {
    if (!byId.has(c.id)) byId.set(c.id, []);
    byId.get(c.id).push(c);
  }
  const strides = [];
  const id1 = byId.get(1)?.[0];
  if (!id1) throw new Error('id1 not found');
  for (let p = id1.start; p + 2 <= id1.end; p += 2) strides.push(u16(buf, p));

  const sizes = [];
  const id2 = byId.get(2)?.[0];
  for (let p = id2.start; p + 4 <= id2.end; p += 4) sizes.push(u32(buf, p));
  const streamBase = [];
  let acc = 0;
  for (let i = 0; i < sizes.length; i += 1) { streamBase[i] = acc; acc += sizes[i]; }

  // Most champions keep geometry in a separate .tpl_data; drone/hands/VI
  // keep it in an external chunk inside .tpl. Pick any chunk whose payload
  // length equals sum(size[]).
  if (!dataBuf || dataBuf.length !== acc) {
    const inline = chunks.find((c) => c.end - c.start === acc);
    if (inline) dataBuf = buf.subarray(inline.start, inline.end);
  }
  if (!dataBuf || dataBuf.length !== acc) {
    throw new Error(`data size ${dataBuf?.length || 0} != ${acc}`);
  }

  // There can be two id3 chunks: inline geometry data and the geometry table.
  // Select the table that actually contains refs (id2) and FVF (id0).
  let id3 = null;
  let gsubs = null;
  for (const c of byId.get(3) || []) {
    if (c.end - c.start === acc) continue;
    const subs = readSubchunks(buf, c.start, c.end);
    if (subs.some((s) => s.id === 2) && subs.some((s) => s.id === 0)) {
      id3 = c;
      gsubs = subs;
      break;
    }
  }
  if (!id3) throw new Error('id3 not found');
  const refsSub = gsubs.find((s) => s.id === 2);
  const fvfSub = gsubs.find((s) => s.id === 0);
  if (!refsSub || !fvfSub) throw new Error('geometry subchunks missing');

  const geomRefs = [];
  {
    let p = refsSub.start;
    while (p < refsSub.end) {
      const rc = buf[p];
      p += 1;
      const refs = [];
      for (let i = 0; i < rc; i += 1) {
        refs.push({ stream: u32(buf, p), offset: u32(buf, p + 4) });
        p += 8;
      }
      geomRefs.push(refs);
    }
  }
  const geomFvf = [];
  {
    let p = fvfSub.start;
    while (p + 11 <= fvfSub.end) {
      geomFvf.push(fvfBits(buf, p));
      p += 11;
    }
  }

  const big4 = (byId.get(4) || []).sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
  if (!big4) throw new Error('id4 not found');
  const subs4 = readSubchunks(buf, big4.start, big4.end);
  const splitSub = subs4.find((s) => s.id === 0);
  const geomSub = subs4.find((s) => s.id === 1);
  const matSub = subs4.find((s) => s.id === 8);
  const oscSub = subs4.find((s) => s.id === 5);

  const geomIndex = [];
  for (let p = geomSub.start; p + 4 <= geomSub.end; p += 4) geomIndex.push(u32(buf, p));

  const splits = [];
  {
    let p = splitSub.start;
    while (p + 16 <= splitSub.end) {
      const firstVertex = u16(buf, p);
      const numVertices = u16(buf, p + 2);
      const firstFace = u16(buf, p + 4);
      const numFaces = u16(buf, p + 6);
      const uvMask = u32(buf, p + 12);
      let pop = 0;
      for (let m = uvMask >>> 0; m; m >>>= 1) pop += m & 1;
      p += 16 + pop * 8;
      splits.push({ firstVertex, numVertices, firstFace, numFaces });
    }
  }

  const oscal = [];
  for (let p = oscSub?.start || 0; oscSub && p + 12 <= oscSub.end; p += 12) {
    oscal.push({
      ox: i16(buf, p), oy: i16(buf, p + 2), oz: i16(buf, p + 4),
      sx: i16(buf, p + 6), sy: i16(buf, p + 8), sz: i16(buf, p + 10),
    });
  }

  const materials = matSub ? parseMaterials(buf, matSub.start, matSub.end, splits.length) : [];

  let oscIndex = 0;
  const positions = [];
  const uvs = [];
  const indices = [];
  const skinWeights = [];
  const skinIndices = [];
  const submeshes = [];
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (let s = 0; s < splits.length; s += 1) {
    const split = splits[s];
    const geom = geomIndex[s];
    const refs = geomRefs[geom] || [];
    const bits = geomFvf[geom] || [];
    if (!refs.length || !split.numVertices) continue;
    const compr = hasFvf(bits, FVF.VERT_COMPR);
    const useOsc = compr && oscal[oscIndex] ? oscal[oscIndex] : null;
    if (compr) oscIndex += 1;

    const fRef = refs.find((r) => (strides[r.stream] || 0) <= 6) || refs[2];
    const vRef = refs
      .filter((r) => r !== fRef)
      .sort((a, b) => (strides[b.stream] || 0) - (strides[a.stream] || 0))[0] || refs[0];
    const uvRef = refs.find((r) => r !== fRef && r !== vRef) || refs[1];
    const vStride = strides[vRef.stream] || 0;
    const vStart = streamBase[vRef.stream] + vRef.offset + split.firstVertex * vStride;

    const uvStride = strides[uvRef?.stream] || 0;
    const uvBase = uvRef ? streamBase[uvRef.stream] + uvRef.offset + split.firstVertex * uvStride : 0;
    const uv = uvLayout(bits, uvStride);

    const fStride = strides[fRef?.stream] || 6;
    const fStart = fRef ? streamBase[fRef.stream] + fRef.offset + split.firstFace * fStride : 0;

    const outBase = positions.length / 3;
    const bbox = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = 0; i < split.numVertices; i += 1) {
      const o = vStart + i * vStride;
      let x, y, z;
      if (compr) {
        const qx = i16(dataBuf, o) / 32767;
        const qy = i16(dataBuf, o + 2) / 32767;
        const qz = i16(dataBuf, o + 4) / 32767;
        if (useOsc) {
          x = qx * useOsc.sx + useOsc.ox;
          y = qy * useOsc.sy + useOsc.oy;
          z = qz * useOsc.sz + useOsc.oz;
        } else {
          x = qx; y = qy; z = qz;
        }
      } else {
        x = f32(dataBuf, o);
        y = f32(dataBuf, o + 4);
        z = f32(dataBuf, o + 8);
      }
      positions.push(x, y, z);
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      bbox[0] = Math.min(bbox[0], x); bbox[1] = Math.min(bbox[1], y); bbox[2] = Math.min(bbox[2], z);
      bbox[3] = Math.max(bbox[3], x); bbox[4] = Math.max(bbox[4], y); bbox[5] = Math.max(bbox[5], z);

      if (uvRef && uvStride >= uv.bytes) {
        const uoPos = uvBase + i * uvStride + uv.offset;
        if (uv.compressed) {
          const qu = i16(dataBuf, uoPos);
          const qv = i16(dataBuf, uoPos + 2);
          uvs.push(qu, qv);
        } else {
          const fu = f32(dataBuf, uoPos);
          const fv = f32(dataBuf, uoPos + 4);
          uvs.push(Math.round(fu * 32767), Math.round((1 - fv) * 32767));
        }
      } else {
        uvs.push(0, 0);
      }

      const posBytes = bits[1] ? (compr ? 8 : 16) : (compr ? 6 : 12);
      const skinPos = o + posBytes;
      const hasSkin = hasFvf(bits, FVF.WEIGHT4) && hasFvf(bits, FVF.INDICES);
      if (hasSkin && skinPos + 8 <= dataBuf.length) {
        skinWeights.push(dataBuf[skinPos], dataBuf[skinPos + 1], dataBuf[skinPos + 2], dataBuf[skinPos + 3]);
        if (hasFvf(bits, FVF.INDICES16)) {
          skinIndices.push(dataBuf[skinPos + 4], dataBuf[skinPos + 6], dataBuf[skinPos + 8], dataBuf[skinPos + 10]);
        } else {
          skinIndices.push(dataBuf[skinPos + 4], dataBuf[skinPos + 5], dataBuf[skinPos + 6], dataBuf[skinPos + 7]);
        }
      } else {
        skinWeights.push(0, 0, 0, 0);
        skinIndices.push(0, 0, 0, 0);
      }
    }

    const iOff = indices.length;
    for (let f = 0; f < split.numFaces; f += 1) {
      const o = fStart + f * fStride;
      const a = u16(dataBuf, o) - split.firstVertex;
      const b = u16(dataBuf, o + 2) - split.firstVertex;
      const c = u16(dataBuf, o + 4) - split.firstVertex;
      if (a < split.numVertices && b < split.numVertices && c < split.numVertices) {
        indices.push(outBase + a, outBase + b, outBase + c);
      }
    }
    const texture = materials[s]?.texture || '';
    submeshes.push({
      vOff: outBase,
      vCount: split.numVertices,
      iOff,
      iCount: indices.length - iOff,
      meshId: geom,
      nodeId: materials[s]?.owner,
      texture,
      materialName: materials[s]?.materialName || '',
      material: texture || `split ${s}`,
      part: splitPart(texture),
      outfit: splitOutfit(texture),
      bbox,
    });
  }

  return {
    positions, uvs, indices, submeshes,
    skinWeights: Uint8Array.from(skinWeights),
    skinIndices: Uint8Array.from(skinIndices),
    bbox: [minX, minY, minZ, maxX, maxY, maxZ],
    splits: splits.length,
    materials: materials.length,
  };
}
