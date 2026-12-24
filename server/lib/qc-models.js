/**
 * Каталог и парсер моделей Quake Champions.
 *
 * QC хранит модели в шаблонах .tpl (Saber3D): контейнер "1SERtpl" → "TPL1" → граф
 * геометрии "OGM1". В графе лежат буферы вершин/индексов и список сабмешей.
 * Здесь читаются позиции (int16, нормализованные как SNorm * 64) и индексы.
 *
 * Источник: D:\QC (распакованный архив игры), каталог [tpl].
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { QC_DIR } from '../config.js';
import { buildChainModel } from './qc-chain.js';

const TPL_DIR = path.join(QC_DIR, '[tpl]');
const GEOMETRY_SCALE = 1 / 512; // int16 SNorm (÷32767) * 64 юнитов

const GROUP_LABELS = {
  pickups: 'Предметы и пикапы',
  weapons: 'Оружие',
  champions: 'Чемпионы',
  companions: 'Компаньоны',
  gore: 'Гибы / gore sets',
  props: 'Объекты и декор',
  effects: 'Эффекты',
  other: 'Прочее',
};

let catalogCache = null;
const championSelectionCache = new Map();

/* ---------- классификация ---------- */

function isQcWeaponPart(name) {
  if (/^wpn_nailgun/i.test(name) || /^wpn_rocket_launcher/i.test(name)) return false;
  if (/^wpn_nail(?:_|$)/i.test(name) || /^wpn_rocket(?:_|$)/i.test(name)) return true;
  return /^(?:wpn_bolt_napalm|wpn_lagbolt_pjl|wpn_waterballoon_pjl|wpn_drone_plasma|wpn_turret_plaster_shot|wpn_swarm_grenade(?:_profile)?)$/i.test(name);
}

function categoryOf(name) {
  if (/^wpn_/i.test(name)) return isQcWeaponPart(name) ? null : 'weapons';
  // Body parts, duplicate mm_* variants and the service "random" model
  // are not separate characters and must stay out of the browser list.
  if (/^(cc_hands_|mm_)/i.test(name) || /^cc_random$/i.test(name)) return null;
  if (/^cc_(drone|engineer_turret)/i.test(name)) return 'companions';
  if (/^cc_[a-z0-9_]+$/i.test(name)) return 'champions';
  if (/_gore_set_/i.test(name)) return 'gore';
  if (/^(artifact_|armor_|health_|mega_|medium_|small_|ammo|.*_item$|.*_ammo$|pickup_)/i.test(name)) return 'pickups';
  if (/^sfx_/i.test(name) || /__sfx_/i.test(name)) return 'effects';
  if (/^(slipgate_|main_menu_|obelisk_|door_|jump_|teleport|cmg_|lootbox|chest|backpack|banner|urn_|pot_|candle|lava|shield|trap_|flag)/i.test(name)) return 'props';
  return 'other';
}

const GAME_NAMES = {
  cc_anarki: 'Anarki',
  cc_athena: 'Athena',
  cc_bj_blazkovicz: 'BJ Blazkowicz',
  cc_clutch: 'Clutch',
  cc_doom_marine: 'Doom Slayer',
  cc_engineer: 'Eisen',
  cc_engineer_turret: 'Eisen Turret',
  cc_hell_knight: 'Hell Knight',
  cc_keel: 'Keel',
  cc_nyx: 'Nyx',
  cc_ranger: 'Ranger',
  cc_scalebearer: 'Scalebearer',
  cc_slash: 'Slash',
  cc_sorlag: 'Sorlag',
  cc_strogg_infiltrator: 'Strogg & Peeker',
  cc_unholy_paladin: 'Unholy Paladin',
  cc_visor: 'Visor',
  cc_wrack: 'Wrack',
  cc_drone: 'Peeker',
  cc_drone_angelic: 'Angelic Peeker',
  cc_drone_lore: 'Lore Peeker',
};

function prettyName(name) {
  return GAME_NAMES[name.toLowerCase()] || name.replace(/__/g, ' / ').replace(/_/g, ' ');
}

// Inseparable companions shown directly under their champion in the browser.
const CHAMPION_COMPANIONS = {
  cc_engineer: ['cc_engineer_turret'],
  cc_strogg_infiltrator: ['cc_drone', 'cc_drone_angelic', 'cc_drone_lore'],
};

/* ---------- низкоуровневое чтение ---------- */

function makeReader(buf, pos = 0) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    pos,
    u8: () => { const v = dv.getUint8(pos); pos += 1; return v; },
    u16: () => { const v = dv.getUint16(pos, true); pos += 2; return v; },
    i16: () => { const v = dv.getInt16(pos, true); pos += 2; return v; },
    u32: () => { const v = dv.getUint32(pos, true); pos += 4; return v; },
    i32: () => { const v = dv.getInt32(pos, true); pos += 4; return v; },
    f32: () => { const v = dv.getFloat32(pos, true); pos += 4; return v; },
    skip: (n) => { pos += n; },
    get pos() { return pos; },
    set pos(v) { pos = v; },
  };
}

function findGraphHeader(buf, from) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let x = Math.max(0, from); x + 40 < buf.length; x += 1) {
    if (dv.getUint16(x, true) !== 0) continue;
    if (dv.getUint32(x + 2, true) !== x + 32) continue;
    const nodeCount = dv.getUint32(x + 8, true);
    const bufferCount = dv.getUint32(x + 12, true);
    const meshCount = dv.getUint32(x + 16, true);
    const subMeshCount = dv.getUint32(x + 20, true);
    if (nodeCount > 0 && nodeCount < 20000
      && bufferCount > 0 && bufferCount < 64
      && meshCount > 0 && meshCount < 256
      && subMeshCount > 0 && subMeshCount < 4096) {
      return x;
    }
  }
  return -1;
}

/**
 * Разбирает буферы и сабмеши графа геометрии.
 * Возвращает сырые позиции (int16), индексы, UV и материалы.
 */
function f16ToF32(u){ const s=(u>>15)&1; let e=(u>>10)&0x1f; let m=u&0x3ff; if(e===0){ if(m===0) return s?-0:0; return (s?-1:1)*Math.pow(2,-14)*(m/1024);} if(e===31) return m?NaN:(s?-Infinity:Infinity); return (s?-1:1)*Math.pow(2,e-15)*(1+m/1024); }

// Best-effort: pre-OGM mesh bound descriptors (Saber3D). Some quantized weapon models
// store per-mesh proportions here; without them int16 vertices decode as a cube.
function findPreHeaderMeshBounds(buf, headerOffset, meshCount){
  try {
    if(!meshCount || meshCount<1 || meshCount>32) return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const recSize = 194;
    const searchStart = Math.max(0, headerOffset - 12000);
    const candidates = [];
    for(let start=searchStart; start <= headerOffset - meshCount*recSize; start++){
      let ok=true; const scales=[];
      for(let m=0;m<meshCount;m++){
        const o=start + m*recSize;
        const x=f16ToF32(dv.getUint16(o,true));
        const y=f16ToF32(dv.getUint16(o+2,true));
        const z=f16ToF32(dv.getUint16(o+4,true));
        if(![x,y,z].every(Number.isFinite)) { ok=false; break; }
        const ax=Math.abs(x), ay=Math.abs(y), az=Math.abs(z);
        if(ax<0.01||ay<0.01||az<0.01||ax>500||ay>500||az>500) { ok=false; break; }
        scales.push([ax,ay,az]);
      }
      if(!ok) continue;
      const r0=scales[0];
      const similar=scales.every(s=>Math.abs(s[0]-r0[0])<Math.max(0.5,r0[0]*0.25) && Math.abs(s[1]-r0[1])<Math.max(0.5,r0[1]*0.25) && Math.abs(s[2]-r0[2])<Math.max(1.0,r0[2]*0.25));
      if(!similar) continue;
      candidates.push({start, scales, dist: headerOffset - (start + meshCount*recSize)});
    }
    if(!candidates.length) return null;
    // Prefer candidates with plausible weapon proportions and larger magnitude.
    const good = candidates.filter(c=>{
      const s=c.scales[0]; const m=Math.max(s[0],s[1],s[2],1e-6);
      const ax=s[0]/m, ay=s[1]/m, az=s[2]/m;
      // reject extreme collapses (these break models like gauntlet/rocket)
      if(Math.min(ax,ay,az) < 0.12) return false;
      return m > 0.5;
    });
    if(!good.length) return null;
    good.sort((a,b)=>{
      const ma=Math.max(...a.scales[0]); const mb=Math.max(...b.scales[0]);
      const ra=a.scales[0][2]/Math.max(a.scales[0][0],a.scales[0][1],1e-6);
      const rb=b.scales[0][2]/Math.max(b.scales[0][0],b.scales[0][1],1e-6);
      const sa = (ma>1?2:0) + (ra>1.2 && ra<6 ? 2:0) - a.dist/100000;
      const sb = (mb>1?2:0) + (rb>1.2 && rb<6 ? 2:0) - b.dist/100000;
      return sb-sa;
    });
    const best=good[0];
    const s0=best.scales[0];
    const m=Math.max(s0[0],s0[1],s0[2],1e-6);
    return { start:best.start, recSize, perMesh: best.scales.map(s=>({extents:s, axisScale:[s[0]/m,s[1]/m,s[2]/m]})) };
  } catch { return null; }
}

export function parseGraph(buf) {
  const ogm = buf.indexOf('OGM1');
  if (ogm < 0) throw new Error('OGM1 не найден');
  const hdr = findGraphHeader(buf, ogm);
  if (hdr < 0) throw new Error('заголовок графа не найден');

  const r = makeReader(buf, hdr + 6);
  const header = {
    root: r.i16(),
    nodeCount: r.u32(),
    bufferCount: r.u32(),
    meshCount: r.u32(),
    subMeshCount: r.u32(),
  };
  r.skip(8);

  const flags = [];
  const sizes = [];
  const lengths = [];
  const buffers = [];
  const submeshes = [];
  const meshes = [];
  let meshSectionEnd = -1;

  // Секции графа: 0 — данные заголовка (уже прочитан), 2 — буферы,
  // 3 — меши, 4 — сабмеши, 5 — дополнительный блок (скининг/LOD), 0xFFFF — конец.
  for (let guard = 0; guard < 32; guard += 1) {
    if (r.pos + 6 > buf.length) break;
    const sentinel = r.u16();
    if (sentinel === 0xffff) break;
    const end = r.u32();
    if (end <= r.pos || end > buf.length) break;

    if (sentinel === 2) {
      while (r.pos < end) {
        const sub = r.u16();
        const subEnd = r.u32();
        if (sub === 0) {
          for (let i = 0; i < header.bufferCount; i += 1) {
            const bitCount = r.u16();
            const bytes = Math.ceil(bitCount / 8);
            const raw = buf.subarray(r.pos, r.pos + bytes);
            r.skip(bytes);
            let value = 0n;
            for (let k = bytes - 1; k >= 0; k -= 1) value = (value << 8n) | BigInt(raw[k]);
            flags.push(value);
          }
        } else if (sub === 1) {
          for (let i = 0; i < header.bufferCount; i += 1) sizes.push(r.u16());
        } else if (sub === 2) {
          for (let i = 0; i < header.bufferCount; i += 1) lengths.push(r.u32());
        } else if (sub === 3) {
          for (let i = 0; i < header.bufferCount; i += 1) {
            buffers.push({ flags: flags[i], size: sizes[i], length: lengths[i], start: r.pos });
            r.skip(lengths[i]);
          }
        }
        if (r.pos !== subEnd) r.pos = subEnd;
      }
    } else if (sentinel === 4) {
      while (r.pos < end) {
        const sub = r.u16();
        const subEnd = r.u32();
        if (sub === 0) {
          const per = Math.floor((subEnd - r.pos) / header.subMeshCount);
          const hasExtra = per > 12;
          for (let i = 0; i < header.subMeshCount; i += 1) {
            const submesh = {
              vOff: r.u16(),
              vCount: r.u16(),
              fOff: r.u16(),
              fCount: r.u16(),
              node: r.i16(),
              skin: r.i16(),
            };
            if (hasExtra) {
              let seekFlags = r.u32();
              submesh.seekFlags = seekFlags;
              // bit 0: 8 bytes (often 2x float32 UV scale in QC TPLs; keep raw for future use)
              for (let bit = 0; bit < 32; bit += 1) {
                if ((seekFlags & 1) !== 0) {
                  const extraOff = r.pos;
                  if (bit === 0 && r.pos + 8 <= buf.length) {
                    const dv2 = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
                    submesh.extra0 = [dv2.getFloat32(extraOff, true), dv2.getFloat32(extraOff + 4, true)];
                  }
                  r.skip(8);
                }
                seekFlags = (seekFlags >>> 1) | ((seekFlags & 1) << 31);
              }
            }
            submeshes.push(submesh);
          }
        } else if (sub === 1) {
          for (const submesh of submeshes) submesh.meshId = r.i32();
        }
        if (r.pos !== subEnd) r.pos = subEnd;
      }
    } else if (sentinel === 3) {
      meshSectionEnd = end;
      while (r.pos < end) {
        const sub = r.u16();
        const subEnd = r.u32();
        if (sub === 2) {
          for (let i = 0; i < header.meshCount; i += 1) {
            const count = r.u8();
            const meshBuffers = [];
            for (let k = 0; k < count; k += 1) {
              meshBuffers.push({ id: r.i32(), offset: r.i32() });
            }
            meshes.push({ buffers: meshBuffers });
          }
        } else if (sub === 0) {
          for (let i = 0; i < header.meshCount; i += 1) {
            const bitCount = r.u16();
            const bytes = Math.ceil(bitCount / 8);
            const raw = buf.subarray(r.pos, r.pos + bytes);
            let value = 0n;
            for (let k = bytes - 1; k >= 0; k -= 1) value = (value << 8n) | BigInt(raw[k]);
            r.skip(bytes);
            meshes[i] ??= { buffers: [] };
            meshes[i].flags = value;
          }
        }
        if (r.pos !== subEnd) r.pos = subEnd;
      }
    }
    if (r.pos !== end) r.pos = end;
    if (buffers.length && submeshes.length) break;
  }

  if (!buffers.length && flags.length === header.bufferCount && sizes.length === header.bufferCount && lengths.length === header.bufferCount) {
    // Скинированные модели хранят данные буферов в отдельном .tpl_data;
    // в .tpl остаются только флаги, размеры элементов и длины.
    let offset = 0;
    for (let i = 0; i < header.bufferCount; i += 1) {
      buffers.push({ flags: flags[i], size: sizes[i], length: lengths[i], start: offset, external: true });
      offset += lengths[i];
    }
  }

  if (!buffers.length || !submeshes.length) {
    throw new Error(`граф неполный (буферов ${buffers.length}, сабмешей ${submeshes.length})`);
  }
    // Best-effort: pre-OGM mesh bound descriptors (Saber3D). Some quantized weapon models
  // store per-mesh proportions here; without them int16 vertices decode as a cube.
  const meshBounds = findPreHeaderMeshBounds(buf, hdr, header.meshCount);
  return { header, buffers, submeshes, meshes, meshSectionEnd, meshBounds, headerOffset: hdr };
}

/* ---------- чтение файла ---------- */

async function readTpl(file) {
  const stat = await fsp.stat(file);
  const size = stat.size;
  let handle;
  try {
    handle = await fsp.open(file, 'r');

    // Заголовок графа лежит в начале, а таблица сабмешей — в конце файла.
    // Читаем только эти два окна, середину (сырые буферы) не трогаем.
    const readHead = async (headSize) => {
      const head = Buffer.alloc(headSize);
      await handle.read(head, 0, headSize, 0);
      return head;
    };

    let headSize = Math.min(size, 2 * 1024 * 1024);
    let head = await readHead(headSize);
    let ogm = head.indexOf('OGM1');
    let hdr = ogm >= 0 ? findGraphHeader(head, ogm) : -1;
    if (hdr < 0 && headSize < size) {
      headSize = Math.min(size, 8 * 1024 * 1024);
      head = await readHead(headSize);
      ogm = head.indexOf('OGM1');
      hdr = ogm >= 0 ? findGraphHeader(head, ogm) : -1;
    }
    if (hdr < 0) return { buf: head, ogm, hdr, size };

    if (headSize >= size) return { buf: head, ogm, hdr, size };

    const tailSize = Math.min(size - headSize, 512 * 1024);
    const sparse = Buffer.alloc(size);
    head.copy(sparse, 0);
    await handle.read(sparse, size - tailSize, tailSize, size - tailSize);
    return { buf: sparse, ogm, hdr, size };
  } finally {
    await handle?.close();
  }
}

/* ---------- каталог ---------- */

function summarize(buf) {
  const graph = parseGraph(buf);
  const verts = graph.buffers.filter((b) => (b.flags & 1n) !== 0n);
  const faces = graph.buffers.filter((b) => b.flags === 0n && b.size === 6);
  const vertCount = verts.reduce((n, b) => n + b.length / b.size, 0);
  const triCount = faces.reduce((n, b) => n + b.length / b.size, 0);
  return { ...graph, vertCount, triCount };
}

export async function listQcModels() {
  if (catalogCache) return catalogCache;

  let files;
  try {
    files = (await fsp.readdir(TPL_DIR)).filter((f) => /\.tpl$/i.test(f)).sort();
  } catch {
    catalogCache = {
      scanned: new Date().toISOString(),
      source: TPL_DIR,
      totalTemplates: 0,
      totalModels: 0,
      groups: [],
      error: 'каталог [tpl] не найден',
    };
    return catalogCache;
  }

  const groups = {};
  for (const id of Object.keys(GROUP_LABELS)) groups[id] = [];

  for (const file of files) {
    const full = path.join(TPL_DIR, file);
    const name = file.replace(/\.tpl$/i, '');
    try {
      const { buf, size } = await readTpl(full);
      let info;
      try {
        info = summarize(buf);
      } catch {
        // окна не покрыли таблицу сабмешей (крупные шаблоны) — читаем файл целиком
        info = summarize(await fsp.readFile(full));
      }
      const category = categoryOf(name);
      if (!category) continue;
      const entry = {
        name,
        game: 'qc',
        display: prettyName(name),
        path: `[tpl]/${file}`,
        size,
        vertices: info.vertCount,
        triangles: info.triCount,
        submeshes: info.header.subMeshCount,
        nodes: info.header.nodeCount,
      };
      groups[category].push(entry);
    } catch {
      /* шаблон без геометрии (навмеш, камера, эффект) — пропускаем */
    }
  }

  for (const id of Object.keys(groups)) {
    groups[id].sort((a, b) => a.name.localeCompare(b.name));
  }

  const byName = new Map();
  for (const list of Object.values(groups)) {
    for (const entry of list) byName.set(entry.name, entry);
  }
  for (const [champion, companions] of Object.entries(CHAMPION_COMPANIONS)) {
    const entry = byName.get(champion);
    if (!entry) continue;
    entry.companions = companions
      .map((name) => byName.get(name))
      .filter(Boolean)
      .map((c) => ({ name: c.name, display: c.display, path: c.path }));
  }

  const totalModels = Object.values(groups).reduce((n, list) => n + list.length, 0);
  catalogCache = {
    scanned: new Date().toISOString(),
    source: TPL_DIR,
    totalTemplates: files.length,
    totalModels,
    groups: Object.entries(GROUP_LABELS)
      .map(([id, label]) => ({ id, label, models: groups[id] }))
      .filter((group) => group.models.length > 0),
  };
  return catalogCache;
}

/* ---------- геометрия одной модели ---------- */

export function resetQcModelsCache() {
  catalogCache = null;
  championSelectionCache.clear();
}

function materialLabel(text) {
  if (!text) return '';
  const stop = new Set([
    'version', 'shadingMtl_Tex', 'shadingMtl_Mtl', 'test', 'tpl_name', 'tpl_obj',
    'true', 'false', 'params', 'materials', 'slots', 'defValue', 'parameter',
  ]);
  const strings = text.match(/[a-zA-Z_][a-zA-Z0-9_./\\-]{3,}/g) || [];
  const candidates = strings
    .map((s) => s.replace(/\\/g, '/'))
    .filter((s) => !stop.has(s) && !/^(gt|glt|glt\.|__type|material)/i.test(s));
  return candidates[0] || '';
}

/**
 * Возвращает имена диффузных текстур (texName) в порядке материала/сабмеша.
 * В шаблоне запись выглядит как "shadingMtl_Tex" + u32 4 + u32 len + "имя".
 */
export function parseMaterialTextures(buf) {
  const key = Buffer.from('shadingMtl_Tex', 'latin1');
  const out = [];
  let pos = 0;
  while ((pos = buf.indexOf(key, pos)) >= 0) {
    const len = buf.readUInt32LE(pos + 18);
    if (len > 0 && len < 160 && pos + 22 + len <= buf.length) {
      const name = buf.subarray(pos + 22, pos + 22 + len).toString('latin1');
      if (/^[\x20-\x7e]+$/.test(name)) out.push(name);
    }
    pos += key.length;
  }
  return out;
}


/**
 * Отбирает сабмеши чемпиона так, чтобы убрать наложенные LOD-копии и варианты
 * скина, но сохранить все части тела. Жадный выбор по покрытию поверхности:
 * сначала самые детальные сабмеши, затем те, что добавляют новые участки.
 * Возвращает индексы исходных сабмешей.
 */
const SUPPORT_TEXTURE = /(?:^|_)(support|proxy|collision|shadow|invisible|dummy|no_?draw|helper|trigger|occluder|platform|floor|wall|ground|terrain|ter|sky|roof|ceiling|door|frame|cage|stand|pedestal|base|beam|scaffold|pipe|truss|metal|hud|emblem|stone|rock|debris|foliage|grass|dirt|sand|snow|water|cloud|fog|decal|lava)(?:_|$)/i;
const HELPER_TEXTURE = /proxy|collision|shadow|invisible|dummy|no_?draw|helper|trigger|occluder/i;
const ITEM_TEXTURE = /(?:^|_)(pickup|wpn|weapon|item|ch_|cc_|mm_|vi_|armor|health|ammo|rune|powerup|flag|key|coin|shard|loot)(?:_|$)/i;

function bboxDiagonal(box) {
  return Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]);
}

function bboxCenter(box) {
  return [(box[0] + box[3]) / 2, (box[1] + box[4]) / 2, (box[2] + box[5]) / 2];
}

function bboxContains(outer, inner) {
  return outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] <= inner[2]
    && outer[3] >= inner[3] && outer[4] >= inner[4] && outer[5] >= inner[5];
}

function unionBoxes(boxes) {
  const out = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const box of boxes) {
    for (let a = 0; a < 3; a += 1) {
      out[a] = Math.min(out[a], box[a]);
      out[a + 3] = Math.max(out[a + 3], box[a + 3]);
    }
  }
  return out;
}

// Оставляет предмет и убирает каркасы/подставки/стены, которые часто
// лежат в том же .tpl (спавнеры, лутбоксы, сцены).
function selectItemChunks(stats, skip = false) {
  const keep = stats.map(() => true);
  if (skip || stats.length < 2) return keep;
  const usable = stats.filter((s) => s.box && s.tris > 0);
  if (!usable.length) return keep;
  const helper = stats.map((s) => HELPER_TEXTURE.test(s.texture || ''));
  const support = stats.map((s) => SUPPORT_TEXTURE.test(s.texture || '') || /^pickup_object/i.test(s.texture || ''));
  if (helper.every((v) => !v) && support.every((v) => !v)) return keep;

  const plain = stats.filter((s, i) => !helper[i] && !support[i] && s.box && s.tris > 0);
  if (!plain.length) return keep;
  const diags = plain.map((s) => bboxDiagonal(s.box)).sort((a, b) => a - b);
  const itemDiag = Math.max(1e-6, diags[Math.floor(diags.length * 0.25)] || diags[0]);
  const coreBoxes = plain
    .filter((s) => bboxDiagonal(s.box) <= itemDiag * 2.5)
    .map((s) => s.box);
  const coreBox = coreBoxes.length ? unionBoxes(coreBoxes) : unionBoxes(plain.map((s) => s.box));
  const coreCenter = bboxCenter(coreBox);
  const isPickup = plain.some((s) => /^(pickup|item|armor|health|ammo|loot)/i.test(s.texture || ''));
  const isWeapon = plain.some((s) => /^(wpn|weapon|rl_)/i.test(s.texture || ''));
  let dropped = 0;
  for (let i = 0; i < stats.length; i += 1) {
    const s = stats[i];
    if (!s.box || !s.tris) { keep[i] = false; dropped += 1; continue; }
    if (helper[i]) { keep[i] = false; dropped += 1; continue; }
    const diag = bboxDiagonal(s.box);
    const center = bboxCenter(s.box);
    const dist = Math.hypot(center[0] - coreCenter[0], center[1] - coreCenter[1], center[2] - coreCenter[2]);
    const tex = s.texture || '';
    const isMetal = /metal/i.test(tex);
    const vitalWeaponPart = isWeapon && /hud|screen|monitor|display|scope/i.test(tex);
    if (support[i]) {
      if (!vitalWeaponPart && (isPickup || !isMetal || diag > itemDiag * 1.8 || dist > itemDiag * 2.5)) {
        keep[i] = false;
        dropped += 1;
      }
    } else if (diag > itemDiag * 3 && dist > itemDiag * 2) {
      keep[i] = false;
      dropped += 1;
    }
  }
  if (dropped && keep.every((v) => !v)) keep.fill(true);
  return keep;
}

function selectWeaponChunks(stats, submeshes) {
  return stats.map(() => true);
}

const OUTFIT_PART_RE = /_(head|hair|torso|body|chest|legs?|arms?|hands?|shoulders?|beard|fur|tail|wings|eye|eyelash|vi|helmet|mask)(?:_[a-z0-9]+)*$/i;

// Эталонные стойки из меню игры: у части чемпионов первый полный
// аутфит оказывается присевшим или служебным.
const DEFAULT_SKINS = {
  doom_marine: 'ch_doommarine_02',
  visor: 'ch_visor_05',
  anarki: 'ch_anarki_04',
  athena: 'ch_athena_03',
  bj_blazkovicz: 'ch_blazkovicz_03',
  keel: 'ch_keel_03',
  nyx: 'ch_nyx_01',
  ranger: 'ch_ranger_01',
  scalebearer: 'ch_scalebearer_01',
  sorlag: 'ch_sorlag_01',
  hell_knight: 'ch_hell_knight_01',
  unholy_paladin: 'ch_unholy_paladine_01',
  strogg_infiltrator: 'ch_strogg_01',
  wrack: 'ch_wrack_mortal',
  engineer: 'ch_engineer_01',
};

function defaultSkinFor(name) {
  const base = String(name || '').replace(/^(?:cc|mm)_/i, '').replace(/^hands_/i, '');
  return DEFAULT_SKINS[base] || '';
}

// Textures do not always use the same token as the model name
// (blazkovicz/bj, doommarine/doom_marine, strogg/strogg_infiltrator...).
const CHAMPION_SKIN_TOKENS = {
  anarki: ['anarki'],
  athena: ['athena'],
  bj_blazkovicz: ['bj', 'blazkovicz', 'blazkowicz'],
  clutch: ['clutch'],
  doom_marine: ['doom', 'doommarine'],
  engineer: ['engineer'],
  hell_knight: ['hell', 'hell_knight'],
  keel: ['keel'],
  nyx: ['nyx'],
  ranger: ['ranger'],
  scalebearer: ['scalebearer'],
  slash: ['slash'],
  sorlag: ['sorlag'],
  strogg_infiltrator: ['strogg'],
  unholy_paladin: ['unholy', 'paladine'],
  visor: ['visor'],
  wrack: ['wrack'],
};

function outfitPrefix(texture) {
  const text = String(texture || '');
  const match = OUTFIT_PART_RE.exec(text);
  if (!match) return '';
  return text.slice(0, match.index);
}

function partCategory(texture) {
  const match = /_(head|hair|torso|body|chest|legs?|arms?|hands?|shoulders?|beard|fur|tail|wings|eye|eyelash|helmet|mask)(?:_|$)/i.exec(String(texture || ''));
  return match ? match[1].toLowerCase() : '';
}

export function selectChampionSkin(graph, preferred = '', metrics = null) {
  const stats = new Map();
  graph.submeshes.forEach((sm, index) => {
    const prefix = outfitPrefix(sm.texture || '');
    if (!prefix) return;
    if (!stats.has(prefix)) stats.set(prefix, { parts: new Set(), tris: 0, minY: Infinity, maxY: -Infinity, height: 0 });
    const item = stats.get(prefix);
    item.tris += sm.fCount || 0;
    const metric = metrics?.get(index);
    if (metric) {
      item.minY = Math.min(item.minY, metric.minY);
      item.maxY = Math.max(item.maxY, metric.maxY);
      item.height = item.maxY - item.minY;
    }
    const part = /_(head|hair|torso|body|chest|legs?|arms?|hands?|shoulders?)(?:_|$)/i.exec(sm.texture || '');
    if (part) item.parts.add(part[1].toLowerCase());
  });
  let chosen = stats.has(preferred) ? preferred : '';
  if (!chosen && stats.size) {
    // Базовый аутфит идёт первым в графе и содержит полный набор частей.
    // Proleague-наборы содержат служебные копии/LOD и визуально ломают
    // сборку, поэтому по умолчанию берём обычный скин.
    // Первый полный аутфит в графе — базовый набор с руками/ногами.
    // Он же используется как эталонная стойка в меню игры.
    for (const [key, value] of stats) {
      const has = (name) => value.parts.has(name);
      if (has('legs') && (has('torso') || has('body') || has('chest')) && has('head')) {
        chosen = key;
        break;
      }
    }
    if (!chosen) chosen = stats.keys().next().value;
  }
  if (!chosen) return null;
  const chosenParts = stats.get(chosen)?.parts || new Set();
  let sharedHairPrefix = '';

  const keep = [];
  for (let index = 0; index < graph.submeshes.length; index += 1) {
    const sm = graph.submeshes[index];
    const texture = sm.texture || '';
    // _vi — это first-person/viewmodel-слой, а не часть третьего лица.
    // В OGM1-моделях он содержит белые коробки и обрезки рук.
    if (!partCategory(texture)) continue;
    if (/gore|blood|gib/i.test(texture)) continue;
    if (/^ch_hands_/i.test(texture)) continue;
    if (/(?:^|_)(grappling|harpoon|weapon|rope|cable|chain|knife|sword|shield|bow)(?:_|$)/i.test(texture)) continue;
    const prefix = outfitPrefix(texture);
    if (prefix && prefix !== chosen) {
      if (/_(eye|eyelash)(?:_|$)/i.test(texture)) {
        // общие глаза/ресницы подходят к любому аутфиту
      } else if (/_(hair)(?:_|$)/i.test(texture) && !chosenParts.has('hair')) {
        // у выбранного аутфита нет своих волос — берём один общий вариант
        if (!sharedHairPrefix) sharedHairPrefix = prefix;
        if (prefix !== sharedHairPrefix) continue;
      } else {
        continue;
      }
    }
    keep.push(index);
  }
  return keep;
}

function selectOutfitLod0(list) {
  const byPart = new Map();
  for (const sm of list) {
    const key = `${sm.texture || ''}|${sm.nodeId ?? sm.node ?? ''}`;
    const prev = byPart.get(key);
    if (!prev || (sm.fCount || 0) > (prev.fCount || 0)) byPart.set(key, sm);
  }
  return [...byPart.values()];
}

function selectChampionSubmeshes(graph, meshInfo, positions, dv) {
  const Q = 3;
  const items = [];
  for (let index = 0; index < graph.submeshes.length; index += 1) {
    const sm = graph.submeshes[index];
    const info = meshInfo[sm.meshId ?? 0];
    if (!info || !info.faceBuffer || !sm.fCount) continue;
    const faceStart = info.faceBase + sm.fOff;
    const faceEnd = Math.min(faceStart + sm.fCount, info.faceBuffer.length / 6);
    if (faceEnd <= faceStart) continue;
    const set = new Set();
    const mn = [Infinity, Infinity, Infinity];
    const mx = [-Infinity, -Infinity, -Infinity];
    let far = 0;
    let verts = 0;
    for (let f = faceStart; f < faceEnd; f += 1) {
      for (let k = 0; k < 3; k += 1) {
        const local = dv.getUint16(info.faceBuffer.start + f * 6 + k * 2, true);
        const v = (info.vertexBase + local) * 3;
        const x = positions[v] * GEOMETRY_SCALE;
        const y = positions[v + 1] * GEOMETRY_SCALE;
        const z = positions[v + 2] * GEOMETRY_SCALE;
        if (!Number.isFinite(x + y + z)) continue;
        verts += 1;
        if (Math.abs(x) > 60 || Math.abs(z) > 60) far += 1;
        const key = ((Math.round(x / Q) + 128) << 16)
          | ((Math.round(y / Q) + 128) << 8)
          | (Math.round(z / Q) + 128);
        set.add(key);
        mn[0] = Math.min(mn[0], x); mn[1] = Math.min(mn[1], y); mn[2] = Math.min(mn[2], z);
        mx[0] = Math.max(mx[0], x); mx[1] = Math.max(mx[1], y); mx[2] = Math.max(mx[2], z);
      }
    }
    if (!set.size) continue;
    items.push({ index, meshId: sm.meshId ?? 0, set, mn, mx, far, verts, tris: faceEnd - faceStart });
  }
  if (items.length <= 4) return items.map((it) => it.index);

  // Битые/служебные меши (гигантские кубы вокруг модели) дают десятки
  // процентов вершин на ±64. Оцениваем долю по всему мешу, а не по сабмешу.
  const meshFar = new Map();
  for (const it of items) {
    const cur = meshFar.get(it.meshId) || { far: 0, verts: 0 };
    cur.far += it.far;
    cur.verts += it.verts;
    meshFar.set(it.meshId, cur);
  }
  const badMeshes = new Set();
  for (const [id, stat] of meshFar) {
    if (stat.verts > 0 && stat.far / stat.verts >= 0.05) badMeshes.add(id);
  }
  const body = items.filter((it) => !badMeshes.has(it.meshId));
  const pool = body.length >= 4 ? body : items;
  const target = new Set();
  for (const it of pool) for (const key of it.set) target.add(key);

  const fullMin = [Infinity, Infinity, Infinity];
  const fullMax = [-Infinity, -Infinity, -Infinity];
  for (const it of pool) {
    for (let a = 0; a < 3; a += 1) {
      fullMin[a] = Math.min(fullMin[a], it.mn[a]);
      fullMax[a] = Math.max(fullMax[a], it.mx[a]);
    }
  }

  const covered = new Set();
  const selected = [];
  const sorted = [...pool].sort((a, b) => b.tris - a.tris);
  const diagOf = (it) => Math.hypot(it.mx[0] - it.mn[0], it.mx[1] - it.mn[1], it.mx[2] - it.mn[2]);
  const centerOf = (it) => [(it.mn[0] + it.mx[0]) / 2, (it.mn[1] + it.mx[1]) / 2, (it.mn[2] + it.mx[2]) / 2];
  for (const it of sorted) {
    const diag = diagOf(it);
    const center = centerOf(it);
    let duplicate = false;
    for (const other of selected) {
      const od = diagOf(other);
      if (Math.abs(diag - od) > Math.max(diag, od) * 0.12) continue;
      const oc = centerOf(other);
      if (Math.hypot(center[0] - oc[0], center[1] - oc[1], center[2] - oc[2]) < 0.75) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) continue;
    let inter = 0;
    for (const key of it.set) if (covered.has(key)) inter += 1;
    if (selected.length && inter / it.set.size > 0.55) continue;
    selected.push(it);
    for (const key of it.set) covered.add(key);
    if (selected.length >= 40) break;
    if (covered.size / target.size > 0.99) break;
  }

  // Добавляем сабмеши, дающие крайние точки (макушка, ступни, руки, подол).
  for (let a = 0; a < 3; a += 1) {
    for (const side of ['mn', 'mx']) {
      const extreme = side === 'mn' ? fullMin[a] : fullMax[a];
      let best = null;
      let bestDelta = Infinity;
      for (const it of selected) {
        const delta = Math.abs(it[side][a] - extreme);
        if (delta < bestDelta) { bestDelta = delta; best = it; }
      }
      if (bestDelta < 0.5) continue;
      let candidate = null;
      let candidateDelta = Infinity;
      for (const it of pool) {
        if (selected.includes(it)) continue;
        const delta = Math.abs(it[side][a] - extreme);
        if (delta < candidateDelta) { candidateDelta = delta; candidate = it; }
      }
      if (candidate && candidateDelta < 0.5) {
        selected.push(candidate);
        for (const key of candidate.set) covered.add(key);
      }
    }
  }

  return selected.map((it) => it.index).sort((a, b) => a - b);
}

function applyHumanoidAnchors(chunks, metas, stats) {
  const height = (box) => box[4] - box[1];
  const legs = [];
  for (let i = 0; i < stats.length; i += 1) {
    if (metas[i]?.part === 'legs' && stats[i]?.box) legs.push({ i, box: stats[i].box });
  }
  if (!legs.length) return;

  // Основная нога — самый высокий кусок. Всё, что выше её верхней границы,
  // но помечено как нога/ботинок, — это обувь, уехавшая к плечам.
  let main = legs[0];
  for (const item of legs) if (height(item.box) > height(main.box)) main = item;
  const mainTop = main.box[4];
  const mainBottom = main.box[1];
  const mainWidth = main.box[3] - main.box[0];
  const mainDepth = main.box[5] - main.box[2];
  for (const item of legs) {
    if (item.i === main.i) continue;
    const box = item.box;
    if (box[1] < mainTop - 2) continue;
    const cx = (box[0] + box[3]) / 2;
    const cz = (box[2] + box[5]) / 2;
    if (cx < main.box[0] - mainWidth * 0.15 || cx > main.box[3] + mainWidth * 0.15) continue;
    if (cz < main.box[2] - mainDepth * 0.25 || cz > main.box[5] + mainDepth * 0.25) continue;
    const shift = mainBottom - box[4];
    if (Math.abs(shift) < 2) continue;
    chunks[item.i].yShift = Math.round(shift * 512);
  }

  const groupBox = (names) => {
    let out = null;
    const indexes = [];
    for (let i = 0; i < stats.length; i += 1) {
      if (!names.includes(metas[i]?.part) || !stats[i]?.box) continue;
      indexes.push(i);
      if (!out) out = [...stats[i].box];
      else {
        out[0] = Math.min(out[0], stats[i].box[0]);
        out[1] = Math.min(out[1], stats[i].box[1]);
        out[2] = Math.min(out[2], stats[i].box[2]);
        out[3] = Math.max(out[3], stats[i].box[3]);
        out[4] = Math.max(out[4], stats[i].box[4]);
        out[5] = Math.max(out[5], stats[i].box[5]);
      }
    }
    return { box: out, indexes };
  };
  const shiftGroup = (indexes, shift) => {
    if (Math.abs(shift) < 3) return;
    for (const i of indexes) chunks[i].yShift = (chunks[i].yShift || 0) + Math.round(shift * 512);
  };

  // Голова/волосы/глаза должны сидеть на шее (верх торса), а не внутри груди.
  const torso = groupBox(['torso', 'body', 'chest']);
  const head = groupBox(['head', 'hair', 'eye']);
  if (torso.box && head.box) {
    const neck = torso.box[4];
    const headBottom = head.box[1];
    if (headBottom < neck - 4) shiftGroup(head.indexes, neck - 2 - headBottom);
    else if (headBottom > neck + 22) shiftGroup(head.indexes, neck + 2 - headBottom);
  }

  // Торс должен стоять на верхней линии ног, а не висеть/утопать.
  if (torso.box) {
    const torsoBottom = torso.box[1];
    if (torsoBottom > mainTop + 6) shiftGroup(torso.indexes, mainTop - 2 - torsoBottom);
    else if (torsoBottom < mainBottom + 2) shiftGroup(torso.indexes, mainTop - 2 - torsoBottom);
  }
}


function dropProxyBoxes(graph, meshInfo, positions, dv) {
  const original = graph.submeshes;
  const meshes = new Map();
  let totalTris = 0;
  for (const sm of original) {
    totalTris += sm.fCount;
    const info = meshInfo[sm.meshId ?? 0];
    if (!info || !info.faceBuffer || !sm.fCount) continue;
    const faceStart = info.faceBase + sm.fOff;
    const faceEnd = Math.min(faceStart + sm.fCount, info.faceBuffer.length / 6);
    if (faceEnd <= faceStart) continue;
    let minX = Infinity; let minZ = Infinity; let maxX = -Infinity; let maxZ = -Infinity;
    let far = 0;
    let verts = 0;
    for (let f = faceStart; f < faceEnd; f += 1) {
      for (let k = 0; k < 3; k += 1) {
        const local = dv.getUint16(info.faceBuffer.start + f * 6 + k * 2, true);
        const v = (info.vertexBase + local) * 3;
        const x = positions[v] * GEOMETRY_SCALE;
        const z = positions[v + 2] * GEOMETRY_SCALE;
        if (!Number.isFinite(x + z)) continue;
        verts += 1;
        if (Math.abs(x) > 60 || Math.abs(z) > 60) far += 1;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      }
    }
    const rec = meshes.get(sm.meshId ?? 0) || { far: 0, verts: 0, subs: [], wideLow: false };
    rec.far += far; rec.verts += verts; rec.subs.push(sm);
    if ((maxX - minX) > 80 && (maxZ - minZ) > 80 && faceEnd - faceStart < 1000) rec.wideLow = true;
    meshes.set(sm.meshId ?? 0, rec);
  }

  // Чистые меши — без «кубических» вершин на ±64. Если они есть, оставляем
  // только их: так у оружия отбрасывается большой pickup-бокс, а сама
  // модель (даже мелкая) остаётся.
  const clean = [];
  let cleanTris = 0;
  for (const rec of meshes.values()) {
    if (rec.verts > 0 && rec.far / rec.verts < 0.06 && !rec.wideLow) {
      clean.push(...rec.subs);
      cleanTris += rec.subs.reduce((n, sm) => n + sm.fCount, 0);
    }
  }
  if (clean.length) { graph.submeshes = clean; return; }

  // Если чистых нет — убираем только явные широкие low-poly кубы.
  const keep = [];
  let keptTris = 0;
  for (const rec of meshes.values()) {
    if (rec.wideLow) continue;
    keep.push(...rec.subs);
    keptTris += rec.subs.reduce((n, sm) => n + sm.fCount, 0);
  }
  if (keep.length && keptTris >= totalTris * 0.2) graph.submeshes = keep;
}

function dropLargeBoxes(list, meshInfo, positions, dv) {
  const keep = [];
  for (const sm of list) {
    const info = meshInfo[sm.meshId ?? 0];
    if (!info || !info.faceBuffer || !sm.fCount) continue;
    const faceStart = info.faceBase + sm.fOff;
    const faceEnd = Math.min(faceStart + sm.fCount, info.faceBuffer.length / 6);
    if (faceEnd <= faceStart) continue;
    const mn = [Infinity, Infinity, Infinity];
    const mx = [-Infinity, -Infinity, -Infinity];
    for (let f = faceStart; f < faceEnd; f += 1) {
      for (let k = 0; k < 3; k += 1) {
        const local = dv.getUint16(info.faceBuffer.start + f * 6 + k * 2, true);
        const v = (info.vertexBase + local) * 3;
        for (let a = 0; a < 3; a += 1) {
          const p = positions[v + a] * GEOMETRY_SCALE;
          mn[a] = Math.min(mn[a], p);
          mx[a] = Math.max(mx[a], p);
        }
      }
    }
    const sizes = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
    const cubeLike = Math.min(...sizes) > 24 && (sm.fCount || 0) < 1600;
    if (cubeLike) continue;
    keep.push(sm);
  }
  return keep.length ? keep : list;
}

function chainModelToQcm1(name, found, tplBuf, dataBuf, options = {}) {
  const model = buildChainModel(tplBuf, dataBuf, name);
  const positions = new Int16Array(model.positions.length);
  for (let i = 0; i < model.positions.length; i += 1) {
    const v = Math.round(model.positions[i] * 512);
    positions[i] = Math.max(-32768, Math.min(32767, v));
  }
  const uvs = Int16Array.from(model.uvs);
  const indices = Uint32Array.from(model.indices);
  const CHAIN_DROP_RE = /(?:^|_)(?:gore|gores|hud_drone|ranger_retro|sorlag_mech|banner|default|red)(?:_|$)/i;
  let allSubmeshes = model.submeshes.filter((sm) => (
    sm.iCount > 0 &&
    sm.materialName &&
    !CHAIN_DROP_RE.test(sm.materialName)
  ));
  // Anarki's board is stored as several LOD copies with the same bbox.
  const hoverboards = allSubmeshes.filter((sm) => /hoverboard/i.test(sm.materialName || ''));
  if (hoverboards.length > 1) {
    const best = hoverboards.reduce((a, b) => (b.iCount > a.iCount ? b : a));
    allSubmeshes = allSubmeshes.filter((sm) => !/hoverboard/i.test(sm.materialName || '') || sm === best);
  }
  // Chain files contain multiple LOD copies of the same textured part.
  // LOD copies may use different material node ids, so match by texture+bbox.
  const deduped = [];
  for (const sm of allSubmeshes) {
    const b = sm.bbox || [0, 0, 0, 0, 0, 0];
    const center = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
    const diag = Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]) || 0.001;
    const dup = deduped.find((o) => {
      if (o.sm.texture !== sm.texture) return false;
      const ob = o.sm.bbox || [0, 0, 0, 0, 0, 0];
      const oc = [(ob[0] + ob[3]) / 2, (ob[1] + ob[4]) / 2, (ob[2] + ob[5]) / 2];
      const od = Math.hypot(ob[3] - ob[0], ob[4] - ob[1], ob[5] - ob[2]) || 0.001;
      return Math.hypot(center[0] - oc[0], center[1] - oc[1], center[2] - oc[2]) < 0.005 &&
        od / diag > 0.8 && od / diag < 1.25;
    });
    if (!dup) {
      deduped.push({ sm, diag });
    } else if (sm.iCount > dup.sm.iCount) {
      dup.sm = sm;
    }
  }
  allSubmeshes = deduped.map((o) => o.sm);
  // Head textures often contain several LOD node sets in one file. Keeping
  // more than one node set causes z-fighting at close range. Pick the node
  // with the largest total index count per head/face texture.
  // All chain textures contain several LOD node sets. Keeping more than one
  // set causes close-range z-fighting. Pick the richest node per texture.
  const nodeTotals = new Map();
  for (const sm of allSubmeshes) {
    if (!sm.texture || sm.nodeId == null) continue;
    const key = `${sm.texture}|${sm.nodeId}`;
    nodeTotals.set(key, (nodeTotals.get(key) || 0) + (sm.iCount || 0));
  }
  const keepNode = new Map();
  for (const [key, total] of nodeTotals) {
    const [texture, nodeId] = key.split('|');
    const prev = keepNode.get(texture);
    if (!prev || total > prev.total) keepNode.set(texture, { nodeId, total });
  }
  const headFiltered = allSubmeshes.filter((sm) => {
    if (!sm.texture || sm.nodeId == null) return true;
    return String(sm.nodeId) === String(keepNode.get(sm.texture)?.nodeId);
  });

  const outfits = new Map();
  for (const sm of headFiltered) {
    if (!sm.outfit) continue;
    if (!outfits.has(sm.outfit)) outfits.set(sm.outfit, new Set());
    if (sm.part) outfits.get(sm.outfit).add(sm.part);
  }
  const requested = String(options.skin || defaultSkinFor(name) || '').toLowerCase();
  let chosen = '';
  if (requested && outfits.has(requested)) chosen = requested;
  if (!chosen) {
    for (const [id, parts] of outfits) {
      if (parts.has('legs') && (parts.has('torso') || parts.has('body')) && parts.has('head')) {
        chosen = id;
        break;
      }
    }
  }
  if (!chosen && outfits.size) chosen = [...outfits.keys()][0];
  const championLike = /^(cc|mm)_/i.test(name);
  const sharedMaterial = (sm) => (
    sm.materialName === 'metal_01' ||
    /(?:^|_)(?:eye|eyelash)(?:_|$)/i.test(sm.materialName || '')
  );
  const kept = chosen && championLike
    ? headFiltered.filter((sm) => (
      sm.outfit === chosen ||
      (!sm.outfit && sharedMaterial(sm)) ||
      /hoverboard/i.test(sm.materialName || '')
    ))
    : headFiltered;
  const hoverSkin = /^ch_anarki_(01|04|05)$/.test(chosen) ? chosen : 'ch_anarki_01';
  const hoverTexture = `${hoverSkin}_hoverboard`;
  const submeshes = kept.map((sm) => {
    const isHoverboard = /hoverboard/i.test(sm.materialName || '');
    const texture = isHoverboard ? hoverTexture : sm.texture;
    return {
      ...sm,
      texture,
      material: texture || sm.material || 'material',
    };
  });
  const keptBox = kept.length
    ? kept.reduce((b, sm) => (sm.bbox ? [
      Math.min(b[0], sm.bbox[0]), Math.min(b[1], sm.bbox[1]), Math.min(b[2], sm.bbox[2]),
      Math.max(b[3], sm.bbox[3]), Math.max(b[4], sm.bbox[4]), Math.max(b[5], sm.bbox[5]),
    ] : b), [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])
    : model.bbox;
  const textures = [...new Set(submeshes.map((sm) => sm.texture).filter(Boolean))];
  const meta = {
    name,
    display: found.display,
    game: 'Quake Champions',
    lodMode: 'chain',
    vertexCount: positions.length / 3,
    indexCount: indices.length,
    triangleCount: indices.length / 3,
    scale: 1 / 512,
    uv: true,
    bbox: keptBox,
    submeshes,
    materials: textures.map((texture) => ({ name: texture })),
    textures,
    sockets: null,
  };
  const withSkin = /^(cc|mm)_slash$/i.test(name) &&
    model.skinWeights?.length === positions.length / 3 * 4;
  if (withSkin) meta.skin = { weights: 'u8', indices: 'u8', bones: 102 };
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const header = Buffer.alloc(16);
  header.write('QCM1', 0, 'latin1');
  header.writeUInt32LE(metaBuf.length, 4);
  header.writeUInt32LE(indices.length, 8);
  header.writeUInt32LE(positions.length / 3, 12);
  const parts = [
    header,
    metaBuf,
    Buffer.from(positions.buffer),
    Buffer.from(uvs.buffer),
    Buffer.from(indices.buffer),
  ];
  if (withSkin) {
    parts.push(Buffer.from(model.skinWeights.buffer), Buffer.from(model.skinIndices.buffer));
  }
  return Buffer.concat(parts);
}

export async function readQcModel(nameInput, options = {}) {
  const catalog = await listQcModels();
  const name = path.basename(String(nameInput || '')).replace(/\.tpl$/i, '');
  let found = null;
  for (const group of catalog.groups) {
    found = group.models.find((m) => m.name === name);
    if (found) break;
  }
  if (!found) {
    const err = new Error('модель не найдена');
    err.status = 404;
    throw err;
  }

  let readName = name;
  let buf = await fsp.readFile(path.join(TPL_DIR, `${readName}.tpl`));

  // Chain is the primary path for every champion / hands / VI model.
  // Geometry may live in .tpl_data or inline in the .tpl; buildChainModel
  // resolves both. OGM1 remains a fallback for unexpected model variants.
  if (/^(cc|mm)_|^vi_/i.test(name)) {
    let chainData = null;
    try {
      chainData = await fsp.readFile(path.join(TPL_DIR, `${readName}.tpl_data`));
    } catch {
      chainData = null;
    }
    try {
      return chainModelToQcm1(name, found, buf, chainData, options);
    } catch (chainErr) {
      if (process.env.QC_CHAIN_DEBUG) {
        console.warn(`chain ${name}: ${chainErr.message}`);
      }
    }
  }

  if (/^cc_/i.test(name) && !/^cc_(clutch|slash)$/i.test(name)) {
    const alt = `mm_${name.slice(3)}`;
    if (catalog.groups.some((group) => group.models.some((model) => model.name === alt))) {
      readName = alt;
      buf = await fsp.readFile(path.join(TPL_DIR, `${readName}.tpl`));
    }
  }
  const graph = parseGraph(buf);
  const materialInfo = parseSubmeshMaterials(buf);
  if (materialInfo?.length) {
    graph.submeshes.forEach((submesh, index) => {
      submesh.texture = materialInfo[index]?.texture || '';
      submesh.nodeId = materialInfo[index]?.nodeId;
    });
  } else {
    const textureNames = parseMaterialTextures(buf);
    if (textureNames.length) {
      const total = graph.submeshes.length;
      graph.submeshes.forEach((submesh, index) => {
        const mapped = textureNames[index]
          ? index
          : Math.min(textureNames.length - 1, Math.floor(index * textureNames.length / total));
        submesh.texture = textureNames[mapped] || '';
      });
    }
  }

  // Чемпионы содержат несколько вариантов скина и LOD-уровней.
  // Отбор делается после разбора мешей, чтобы не рисовать наложенные копии.
  const lodOption = options.lod || 'all';
  let lodMode = lodOption;
  const isChampion = /^(cc_|mm_)/.test(name);
  const showAll = options.full === '1' || options.full === true;
  const external = graph.buffers.some((b) => b.external);
  const dataBuf = external ? await fsp.readFile(path.join(TPL_DIR, `${readName}.tpl_data`)) : buf;
  const dv = new DataView(dataBuf.buffer, dataBuf.byteOffset, dataBuf.byteLength);

  const isVertex = (b) => Boolean(b) && (b.flags & 1n) !== 0n;
  const isFace = (b) => Boolean(b) && b.flags === 0n && b.size === 6;
  // Глобальная склейка всех вершинных буферов, чтобы индексы модели были едиными.
  const vertexOrder = [];
  const globalVertexBase = new Map();
  let vertexCount = 0;
  graph.buffers.forEach((buffer, index) => {
    if (!isVertex(buffer)) return;
    globalVertexBase.set(index, vertexCount);
    vertexOrder.push({ index, buffer, base: vertexCount });
    vertexCount += buffer.length / buffer.size;
  });

  if (!vertexOrder.length) throw new Error('в модели нет вершинных буферов');

  const positions = new Int16Array(vertexCount * 3);
  let minX = Infinity; let minY = Infinity; let minZ = Infinity;
  let maxX = -Infinity; let maxY = -Infinity; let maxZ = -Infinity;
  let usedMinX = Infinity; let usedMinY = Infinity; let usedMinZ = Infinity;
  let usedMaxX = -Infinity; let usedMaxY = -Infinity; let usedMaxZ = -Infinity;
  let meshBounds = graph.meshBounds;
  if(!meshBounds && /_tp$/i.test(name)){
    try {
      const baseName = name.replace(/_tp$/i,'');
      if(baseName !== name){
        const baseBuf = await fsp.readFile(path.join(TPL_DIR, `${baseName}.tpl`)).catch(()=>null);
        if(baseBuf){ const bg = parseGraph(baseBuf); meshBounds = bg.meshBounds || null; }
      }
    } catch {}
  }
  const quantAxisScale = (meshBounds?.perMesh?.[0]?.axisScale) || null;
  for (const { buffer, base } of vertexOrder) {
    const count = buffer.length / buffer.size;
    const isQuantized = (buffer.flags & 8n) !== 0n;
    const ax = (isQuantized && quantAxisScale) ? quantAxisScale : [1,1,1];
    for (let i = 0; i < count; i += 1) {
      const off = buffer.start + i * buffer.size;
      let x;
      let y;
      let z;
      if (isQuantized) {
        x = dv.getInt16(off, true);
        y = dv.getInt16(off + 2, true);
        z = dv.getInt16(off + 4, true);
      } else {
        const clamp = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32 * 512)));
        x = clamp(dv.getFloat32(off, true));
        y = clamp(dv.getFloat32(off + 4, true));
        z = clamp(dv.getFloat32(off + 8, true));
      }
      // Keep raw stored positions, but apply per-axis correction for quantized cube-normalized meshes.
      const sx = isQuantized ? ax[0] : 1;
      const sy = isQuantized ? ax[1] : 1;
      const sz = isQuantized ? ax[2] : 1;
      const out = (base + i) * 3;
      positions[out] = Math.round(x * sx);
      positions[out + 1] = Math.round(y * sy);
      positions[out + 2] = Math.round(z * sz);
      const px = positions[out] * GEOMETRY_SCALE;
      const py = positions[out + 1] * GEOMETRY_SCALE;
      const pz = positions[out + 2] * GEOMETRY_SCALE;
      minX = Math.min(minX, px); maxX = Math.max(maxX, px);
      minY = Math.min(minY, py); maxY = Math.max(maxY, py);
      minZ = Math.min(minZ, pz); maxZ = Math.max(maxZ, pz);
    }
  }

  const meshInfo = graph.meshes.map((mesh) => {
    const vertexEntry = mesh.buffers.find((b) => isVertex(graph.buffers[b.id]));
    const faceEntry = mesh.buffers.find((b) => isFace(graph.buffers[b.id]));
    if (!vertexEntry || !faceEntry) return null;
    const vertexBuffer = graph.buffers[vertexEntry.id];
    const faceBuffer = graph.buffers[faceEntry.id];
    const uvEntry = mesh.buffers.find((b) => {
      const buffer = graph.buffers[b.id];
      return buffer && (buffer.flags & 0x02000000n) !== 0n && buffer.size >= 4;
    });
    const uvBuffer = uvEntry ? graph.buffers[uvEntry.id] : null;
    const uvCompressed = uvBuffer ? (uvBuffer.flags & 0x40000000n) !== 0n : false;
    const uvBytes = uvCompressed ? 4 : 8;
    return {
      vertexBase: globalVertexBase.get(vertexEntry.id) + vertexEntry.offset / vertexBuffer.size,
      faceBase: faceEntry.offset / faceBuffer.size,
      faceBuffer,
      uvBuffer,
      uvBase: uvEntry ? uvEntry.offset / uvBuffer.size : 0,
      uvCompressed,
      uvOffset: uvBuffer ? Math.max(0, uvBuffer.size - uvBytes) : 0,
    };
  });

  const skinMetrics = new Map();
  graph.submeshes.forEach((sm, index) => {
    const info = meshInfo[sm.meshId ?? 0];
    if (!info) return;
    const base = info.vertexBase + (sm.vOff || 0);
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < (sm.vCount || 0); i += 1) {
      const at = (base + i) * 3 + 1;
      if (at < 0 || at >= positions.length) continue;
      minY = Math.min(minY, positions[at]);
      maxY = Math.max(maxY, positions[at]);
    }
    if (Number.isFinite(minY)) skinMetrics.set(index, { minY: minY * GEOMETRY_SCALE, maxY: maxY * GEOMETRY_SCALE });
  });

  if (isChampion && lodOption !== 'all' && graph.submeshes.length > 8) {
    let selection = selectChampionSkin(graph, options.skin || defaultSkinFor(name), skinMetrics);
    let chosen = null;
    if (selection && selection.length) {
      const filtered = selection.map((index) => graph.submeshes[index]);
      // Оставляем LOD0 каждой части выбранного аутфита и не выбрасываем
      // перекрывающиеся слои (тело под одеждой/бронёй).
      chosen = selectOutfitLod0(filtered);
    }
    if (!chosen || !chosen.length) {
      let fallback = championSelectionCache.get(name);
      if (!fallback) {
        fallback = selectChampionSubmeshes(graph, meshInfo, positions, dv);
        championSelectionCache.set(name, fallback);
      }
      chosen = fallback.map((index) => graph.submeshes[index]).filter(Boolean);
    }
    if (chosen.length) {
      // Страховка: у выбранного аутфита обязательно должны быть ноги,
      // туловище и голова. Если какой-то части нет — добираем её из
      // ближайшего полного аутфита.
      const have = new Set(chosen.map((sm) => partCategory(sm.texture || '')));
      const addMissing = (test) => {
        if ([...have].some(test)) return;
        const extra = selectOutfitLod0(graph.submeshes.filter((sm) => test(partCategory(sm.texture || ''))));
        for (const sm of extra) {
          if (!chosen.includes(sm)) chosen.push(sm);
          have.add(partCategory(sm.texture || ''));
        }
      };
      addMissing((p) => p === 'legs');
      addMissing((p) => p === 'torso' || p === 'body' || p === 'chest');
      addMissing((p) => p === 'head');
    }
    if (chosen.length && chosen.length < graph.submeshes.length) {
      chosen = dropLargeBoxes(chosen, meshInfo, positions, dv);
      graph.submeshes = chosen;
      lodMode = 'surface';
    }
  }

  let submeshes = [];
  let faceChunks = [];
  for (const submesh of graph.submeshes) {
    const info = meshInfo[submesh.meshId ?? 0];
    if (!info || !info.faceBuffer) continue;
    if (!submesh.fCount || !submesh.vCount) continue;
    const faceStart = info.faceBase + submesh.fOff;
    const faceEnd = Math.min(faceStart + submesh.fCount, info.faceBuffer.length / 6);
    if (faceEnd <= faceStart) continue;
    let maxLocal = 0;
    for (let f = faceStart; f < faceEnd; f += 1) {
      for (let k = 0; k < 3; k += 1) {
        maxLocal = Math.max(maxLocal, dv.getUint16(info.faceBuffer.start + f * 6 + k * 2, true));
      }
    }
    // В части сабмешей индексы локальны для диапазона vOff/vCount,
    // в части — глобальны для меша. Определяем по максимальному индексу.
    const indexOff = maxLocal < (submesh.vCount || 0) ? (submesh.vOff || 0) : 0;
    faceChunks.push({
      index: submeshes.length,
      submesh,
      faceBuffer: info.faceBuffer,
      faceStart,
      faceEnd,
      vertexBase: info.vertexBase,
      indexOff,
      uvBuffer: info.uvBuffer,
      uvBase: info.uvBase,
      uvCompressed: info.uvCompressed,
      uvOffset: info.uvOffset,
      maxLocal: (submesh.vOff || 0) + (submesh.vCount || 0),
    });
    submeshes.push({
      vOff: submesh.vOff,
      vCount: submesh.vCount,
      meshId: submesh.meshId ?? 0,
      nodeId: submesh.nodeId ?? null,
      outfit: outfitPrefix(submesh.texture || ''),
      part: partCategory(submesh.texture || ''),
      material: `material ${submesh.meshId ?? 0}`,
      texture: submesh.texture || '',
    });
  }

  // Отбрасываем каркасы/подставки/окружение, оставляя сам предмет.
  const stats = faceChunks.map((chunk, index) => {
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let f = chunk.faceStart; f < chunk.faceEnd; f += 1) {
      for (let k = 0; k < 3; k += 1) {
        const local = dv.getUint16(chunk.faceBuffer.start + f * 6 + k * 2, true);
        const absolute = chunk.vertexBase + chunk.indexOff + local;
        if (absolute < 0 || absolute >= positions.length / 3) continue;
        for (let a = 0; a < 3; a += 1) {
          const value = positions[absolute * 3 + a] * GEOMETRY_SCALE;
          box[a] = Math.min(box[a], value);
          box[a + 3] = Math.max(box[a + 3], value);
        }
      }
    }
    return {
      box: Number.isFinite(box[0]) ? box : null,
      tris: chunk.faceEnd - chunk.faceStart,
      texture: submeshes[index]?.texture || '',
    };
  });
  const isWeaponModel = /^wpn_/i.test(name) && !isChampion;
  const keepChunks = isWeaponModel
    ? selectWeaponChunks(stats, submeshes)
    : selectItemChunks(stats, isChampion || showAll);
  const keptStats = stats.filter((_, index) => keepChunks[index]);
  faceChunks = faceChunks.filter((_, index) => keepChunks[index]);
  submeshes = submeshes.filter((_, index) => keepChunks[index]);
  // if (isChampion) applyHumanoidAnchors(faceChunks, submeshes, keptStats);

  // Скинированные модели используют общий пул вершин: разные сабмеши
  // ссылаются на одни и те же позиции, но с разными UV. Поэтому собираем
  // выходные вершины отдельно для каждого сабмеша (дедуп внутри него).
  const outPositions = [];
  const outUvs = [];
  const outIndices = [];
  let subIndex = 0;
  for (const chunk of faceChunks) {
    const { faceBuffer, faceStart, faceEnd, vertexBase, indexOff = 0, uvBuffer, uvBase, uvCompressed = true, uvOffset = 4, yShift = 0 } = chunk;
    const meta = submeshes[subIndex];
    subIndex += 1;
    meta.vOff = outPositions.length / 3;
    meta.iOff = outIndices.length;
    const cache = new Map();
    for (let f = faceStart; f < faceEnd; f += 1) {
      const off = faceBuffer.start + f * 6;
      const locals = [
        dv.getUint16(off, true),
        dv.getUint16(off + 2, true),
        dv.getUint16(off + 4, true),
      ];
      const corners = [];
      let valid = true;
      for (const local of locals) {
        const absolute = vertexBase + indexOff + local;
        if (absolute < 0 || absolute >= vertexCount) { valid = false; break; }
        let u = 0;
        let v = 0;
        if (uvBuffer) {
          const uvPos = uvBuffer.start + (uvBase + indexOff + local) * uvBuffer.size + uvOffset;
          if (uvCompressed) {
            if (uvPos + 4 <= dataBuf.length) {
              u = dv.getInt16(uvPos, true);
              v = dv.getInt16(uvPos + 2, true);
            }
          } else if (uvPos + 8 <= dataBuf.length) {
            const fu = dv.getFloat32(uvPos, true);
            const fv = dv.getFloat32(uvPos + 4, true);
            u = Math.round(fu * 32767);
            v = Math.round((1 - fv) * 32767);
          }
        }
        const key = `${absolute}:${u}:${v}`;
        let out = cache.get(key);
        if (out === undefined) {
          out = outPositions.length / 3;
          cache.set(key, out);
          const rawX = positions[absolute * 3];
          const rawY = positions[absolute * 3 + 1] + yShift;
          const rawZ = positions[absolute * 3 + 2];
          outPositions.push(rawX, rawY, rawZ);
          outUvs.push(u, v);
          const wx = rawX * GEOMETRY_SCALE;
          const wy = rawY * GEOMETRY_SCALE;
          const wz = rawZ * GEOMETRY_SCALE;
          usedMinX = Math.min(usedMinX, wx); usedMaxX = Math.max(usedMaxX, wx);
          usedMinY = Math.min(usedMinY, wy); usedMaxY = Math.max(usedMaxY, wy);
          usedMinZ = Math.min(usedMinZ, wz); usedMaxZ = Math.max(usedMaxZ, wz);
        }
        corners.push(out);
      }
      if (!valid) continue;
      outIndices.push(corners[0], corners[1], corners[2]);
    }
    meta.vCount = outPositions.length / 3 - meta.vOff;
    meta.iCount = outIndices.length - meta.iOff;
    const smMin = [Infinity, Infinity, Infinity];
    const smMax = [-Infinity, -Infinity, -Infinity];
    for (let v = meta.vOff; v < meta.vOff + meta.vCount; v += 1) {
      for (let a = 0; a < 3; a += 1) {
        const value = outPositions[v * 3 + a] * GEOMETRY_SCALE;
        smMin[a] = Math.min(smMin[a], value);
        smMax[a] = Math.max(smMax[a], value);
      }
    }
    if (Number.isFinite(smMin[0])) meta.bbox = [...smMin, ...smMax];
  }
  const outputVertexCount = outPositions.length / 3;
  const positionsOut = Int16Array.from(outPositions);
  const uvsOut = Int16Array.from(outUvs);
  const indices = Uint32Array.from(outIndices);

  // Материал: первое осмысленное имя текстуры из текстового блока материалов.
  const materialStart = buf.indexOf(Buffer.from('shadingMtl', 'latin1'));
  const materialText = materialStart >= 0
    ? buf.subarray(materialStart, Math.min(buf.length, materialStart + 2048)).toString('latin1')
    : '';
  const label = materialLabel(materialText);
  if (label) {
    for (const sm of submeshes) sm.material = label;
  }

  const meta = {
    name,
    display: found.display,
    game: 'Quake Champions',
    lodMode,
    vertexCount: outputVertexCount,
    indexCount: outIndices.length,
    triangleCount: outIndices.length / 3,
    scale: GEOMETRY_SCALE,
    uv: true,
    sockets: parseObjectSockets(buf),
    bbox: Number.isFinite(usedMinX)
      ? [usedMinX, usedMinY, usedMinZ, usedMaxX, usedMaxY, usedMaxZ]
      : [minX, minY, minZ, maxX, maxY, maxZ],
    submeshes: submeshes.filter((sm) => sm.iCount > 0),
    materials: [{ name: label || 'default' }],
    textures: [...new Set(submeshes.map((sm) => sm.texture).filter(Boolean))],
  };

  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const header = Buffer.alloc(16);
  header.write('QCM1', 0, 'latin1');
  header.writeUInt32LE(metaBuf.length, 4);
  header.writeUInt32LE(outIndices.length, 8);
  header.writeUInt32LE(outputVertexCount, 12);

  return Buffer.concat([
    header,
    metaBuf,
    Buffer.from(positionsOut.buffer, positionsOut.byteOffset, positionsOut.byteLength),
    Buffer.from(uvsOut.buffer, uvsOut.byteOffset, uvsOut.byteLength),
    Buffer.from(indices.buffer, indices.byteOffset, indices.byteLength),
  ]);
}

function catalogModel(catalog, name) {
  for (const group of catalog.groups) {
    const found = group.models.find((model) => model.name === name);
    if (found) return found;
  }
  return null;
}

function resolveReadName(catalog, name) {
  if (/^cc_/i.test(name)) {
    const alt = `mm_${name.slice(3)}`;
    if (catalogModel(catalog, alt)) return alt;
  }
  return name;
}

function itemSlot(name) {
  const text = String(name).toLowerCase();
  if (/(mask|helmet|hat|crown|antler|ears|horn|skull|digitalface|unicorn|caco|egg|flower|summer|fisherman|cap|iroquois|chefhat|mustache|antenna|jackolantern|snowhead|hologram|visor)/.test(text)) return 'head';
  if (/(backpack|jetpack|toolpack|wing|holowings|safe|engine|chandelier|tutu|belt|banner|spoiler)/.test(text)) return 'back';
  if (/(skate|hoverboard|broom)/.test(text)) return 'board';
  if (/(bow|shield|sword|knife|chainsaw|laser|necronomicon|electroweld|board|colba|dopefish|harpoon)/.test(text)) return 'hand';
  return 'other';
}

export async function listQcCustomization(nameInput) {
  const catalog = await listQcModels();
  const name = path.basename(String(nameInput || '')).replace(/\.tpl$/i, '');
  const found = catalogModel(catalog, name);
  if (!found) {
    const err = new Error('модель не найдена');
    err.status = 404;
    throw err;
  }
  const readName = resolveReadName(catalog, name);
  const buf = await fsp.readFile(path.join(TPL_DIR, `${readName}.tpl`));
  const materialInfo = parseSubmeshMaterials(buf);
  const textures = materialInfo?.length
    ? materialInfo.map((item) => item.texture).filter(Boolean)
    : parseMaterialTextures(buf);
  const championBase = name.replace(/^(cc|mm)_/i, '').toLowerCase();

  const skinMap = new Map();
  const partMap = new Map();
  for (const texture of textures) {
    const prefix = outfitPrefix(texture);
    if (prefix) {
      if (!skinMap.has(prefix)) skinMap.set(prefix, { id: prefix, label: prefix.replace(/^ch_[a-z0-9]+_/i, ''), count: 0, parts: new Set() });
      const item = skinMap.get(prefix);
      item.count += 1;
      const part = /_(head|hair|torso|body|chest|legs?|arms?|hands?|shoulders?)(?:_|$)/i.exec(texture || '');
      if (part) item.parts.add(part[1].toLowerCase());
    }
    const part = /_(legs?|torso|body|chest|head|hair|arms?|hands?|shoulders?)(?:_|$)/i.exec(texture || '');
    if (part) {
      const id = part[1].toLowerCase().replace(/s$/, '');
      partMap.set(id, (partMap.get(id) || 0) + 1);
    }
  }

  const championToken = championBase.split('_')[0];
  const items = [];
  for (const group of catalog.groups) {
    for (const model of group.models) {
      if (!/^vi_/i.test(model.name)) continue;
      // vi_*_char_01 are collision/statue proxies, not equipable cosmetics.
      if (/^vi_.*_char_01$/i.test(model.name)) continue;
      const rest = model.name.slice(3).toLowerCase();
      const token = rest.split('_')[0];
      const owned = rest.startsWith(`${championBase}_`) || token === championToken
        || rest.startsWith(`${championBase.replace(/_/g, '')}_`);
      // Only champion-exclusive cosmetics; global belts/crowns/hats are
      // intentionally not shown in a champion's customization list.
      if (!owned) continue;
      const slot = itemSlot(model.name);
      let label = model.name.slice(3).replace(/_/g, ' ');
      if (slot === 'board') label = label.replace(/\bskate\b/g, 'hoverboard');
      items.push({ name: model.name, slot, label });
    }
  }
  items.sort((a, b) => a.slot.localeCompare(b.slot) || a.label.localeCompare(b.label));

  const allowedSkinTokens = CHAMPION_SKIN_TOKENS[championBase] || [championBase.split('_')[0]];
  const skins = [...skinMap.values()]
    .filter((skin) => {
      const token = skin.id.replace(/^ch_/i, '').split('_')[0].toLowerCase();
      if (!allowedSkinTokens.includes(token)) return false;
      const parts = skin.parts;
      const hasLegs = parts.has('legs') || parts.has('leg');
      const hasTorso = parts.has('torso') || parts.has('body') || parts.has('chest');
      const hasHead = parts.has('head');
      return hasLegs && hasTorso && hasHead;
    })
    .sort((a, b) => {
      if (a.label === 'proleague') return 1;
      if (b.label === 'proleague') return -1;
      return a.label.localeCompare(b.label, 'en', { numeric: true });
    });
  const parts = [...partMap].map(([id, count]) => ({ id, count }));

  return { name, readName, skins, parts, items };
}

function parseObjectSockets(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const ogm = buf.indexOf('OGM1');
  if (ogm < 0) return null;
  let p = ogm + 4;
  p += 2; // graph type
  p += 4; // two unknown u16
  if (dv.getUint8(p) === 0) return null;
  p += 1;
  const count = dv.getInt16(p, true);
  p += 2;
  const propertyCount = dv.getUint16(p + 2, true);
  p += 6;
  if (count <= 0 || count > 20000) return null;

  const local = Array.from({ length: count }, () => null);
  const readMatrix = () => {
    const m = new Array(16);
    for (let i = 0; i < 16; i += 1) { m[i] = dv.getFloat32(p, true); p += 4; }
    return m;
  };
  const skipString32 = () => {
    const n = dv.getInt32(p, true);
    p += 4 + Math.max(0, n);
  };

  try {
    for (let prop = 0; prop <= Math.min(propertyCount - 1, 10); prop += 1) {
      const present = dv.getUint8(p);
      p += 1;
      if (!present) continue;
      if (prop === 0 || (prop >= 3 && prop <= 7)) {
        p += count * 2;
      } else if (prop === 2) {
        p += count * 8;
      } else if (prop === 1 || prop === 8) {
        for (let i = 0; i < count; i += 1) skipString32();
      } else if (prop === 9) {
        for (let i = 0; i < count; i += 1) local[i] = readMatrix();
      } else if (prop === 10) {
        p += count * 64;
      }
    }
  } catch {
    return null;
  }

  // Список имён узлов лежит в текстовом блоке ANIM_PROP; имена идут
  // в том же порядке, что и MatrixLT объектов.
  const marker = Buffer.from([6, 0, 0, 0, ...Buffer.from('CENTRE'), 8, 0, 0, 0, ...Buffer.from('BACKdown')]);
  const at = buf.indexOf(marker);
  if (at < 4) return null;
  let q = at;
  const names = [];
  for (let i = 0; i < count + 64; i += 1) {
    if (q + 4 > buf.length) break;
    const n = dv.getUint32(q, true);
    if (n < 1 || n > 120 || q + 4 + n > buf.length) break;
    const text = buf.subarray(q + 4, q + 4 + n).toString('latin1');
    if (!/^[\x20-\x7e]+$/.test(text)) break;
    names.push({ text, index: i });
    q += 4 + n;
  }
  if (!names.length) return null;

  const wanted = new Map([
    ['HEAD', 'head'],
    ['CHEST', 'chest'],
    ['HANDL', 'handL'],
    ['HANDR', 'handR'],
    ['BACKup', 'backUp'],
    ['BACKmiddle', 'back'],
    ['BACKdown', 'backDown'],
    ['CENTRE', 'center'],
  ]);
  const sockets = {};
  for (const { text, index } of names) {
    const key = wanted.get(text);
    if (!key || !local[index]) continue;
    const m = [...local[index]];
    m[12] *= 64;
    m[13] *= 64;
    m[14] *= 64;
    sockets[key] = m;
    if (sockets.backUp && sockets.back && sockets.backDown && sockets.head
      && sockets.handL && sockets.handR && sockets.center) break;
  }
  return Object.keys(sockets).length ? sockets : null;
}

function skipMaterialValue(dv, pos, type) {
  let p = pos;
  if (type === 1 || type === 2) return p + 4;
  if (type === 3) return p + 1;
  if (type === 4) {
    const n = dv.getUint32(p, true);
    return p + 4 + n;
  }
  if (type === 6) {
    const count = dv.getUint32(p, true);
    p += 4;
    for (let i = 0; i < count; i += 1) {
      const t = dv.getUint32(p, true);
      p = skipMaterialValue(dv, p + 4, t);
    }
    return p;
  }
  if (type === 7) return skipMaterialBlock(dv, p);
  return p;
}

function skipMaterialBlock(dv, pos) {
  let p = pos;
  const count = dv.getUint32(p, true);
  p += 4;
  for (let i = 0; i < count; i += 1) {
    const nameLength = dv.getUint32(p, true);
    p += 4 + nameLength;
    const type = dv.getUint32(p, true);
    p += 4;
    p = skipMaterialValue(dv, p, type);
    if (p > dv.byteLength) return dv.byteLength;
  }
  return p;
}

export function parseSubmeshNodeIds(buf) {
  const ogm = buf.indexOf('OGM1');
  if (ogm < 0) return null;
  const hdr = findGraphHeader(buf, ogm);
  if (hdr < 0) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint32(hdr + 20, true);
  let p = hdr + 32;
  for (let guard = 0; guard < 16; guard += 1) {
    if (p + 6 > buf.length) break;
    const sentinel = dv.getUint16(p, true);
    if (sentinel === 0xffff) break;
    const end = dv.getUint32(p + 2, true);
    if (end <= p || end > buf.length) break;
    if (sentinel === 4) {
      let q = p + 6;
      while (q + 6 <= end) {
        const sub = dv.getUint16(q, true);
        const subEnd = dv.getUint32(q + 2, true);
        if (sub === 8) {
          let r = q + 6;
          const ids = [];
          try {
            for (let i = 0; i < count; i += 1) {
              ids.push(dv.getUint16(r, true));
              r += 2;
              r = skipMaterialBlock(dv, r);
            }
          } catch {
            return ids.length ? ids : null;
          }
          return ids;
        }
        if (subEnd <= q || subEnd > end) break;
        q = subEnd;
      }
    }
    p = end;
  }
  return null;
}

export function parseObjectMatrices(buf) {
  const ogm = buf.indexOf('OGM1');
  if (ogm < 0) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = ogm + 4 + 2 + 4;
  if (dv.getUint8(p) === 0) return null;
  p += 1;
  const count = dv.getInt16(p, true);
  p += 2;
  const propertyCount = dv.getUint16(p + 2, true);
  p += 6;
  if (count <= 0 || count > 20000) return null;
  const local = Array.from({ length: count }, () => null);
  const readMatrix = () => {
    const m = new Array(16);
    for (let i = 0; i < 16; i += 1) { m[i] = dv.getFloat32(p, true); p += 4; }
    return m;
  };
  try {
    for (let prop = 0; prop <= Math.min(propertyCount - 1, 10); prop += 1) {
      const present = dv.getUint8(p);
      p += 1;
      if (!present) continue;
      if (prop === 0 || (prop >= 3 && prop <= 7)) {
        p += count * 2;
      } else if (prop === 2) {
        p += count * 8;
      } else if (prop === 1 || prop === 8) {
        for (let i = 0; i < count; i += 1) {
          const n = dv.getInt32(p, true);
          p += 4 + Math.max(0, n);
        }
      } else if (prop === 9) {
        for (let i = 0; i < count; i += 1) local[i] = readMatrix();
      } else if (prop === 10) {
        p += count * 64;
      }
    }
  } catch {
    return local;
  }
  return local;
}

function readMaterialValue(dv, pos, type, strings) {
  let p = pos;
  if (type === 1 || type === 2) return p + 4;
  if (type === 3) return p + 1;
  if (type === 4) {
    const n = dv.getUint32(p, true);
    p += 4;
    if (n > 0 && n < 512) {
      strings.push(Buffer.from(dv.buffer, dv.byteOffset + p, n).toString('latin1'));
    }
    return p + n;
  }
  if (type === 6) {
    const count = dv.getUint32(p, true);
    p += 4;
    for (let i = 0; i < count; i += 1) {
      const t = dv.getUint32(p, true);
      p = readMaterialValue(dv, p + 4, t, strings);
    }
    return p;
  }
  if (type === 7) return readMaterialBlock(dv, p, strings);
  return p;
}

function readMaterialBlock(dv, pos, strings) {
  let p = pos;
  const count = dv.getUint32(p, true);
  p += 4;
  for (let i = 0; i < count; i += 1) {
    const nameLength = dv.getUint32(p, true);
    p += 4 + nameLength;
    const type = dv.getUint32(p, true);
    p += 4;
    p = readMaterialValue(dv, p, type, strings);
    if (p > dv.byteLength) return dv.byteLength;
  }
  return p;
}

export function parseSubmeshMaterials(buf) {
  const ogm = buf.indexOf('OGM1');
  if (ogm < 0) return null;
  const hdr = findGraphHeader(buf, ogm);
  if (hdr < 0) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint32(hdr + 20, true);
  let p = hdr + 32;
  for (let guard = 0; guard < 16; guard += 1) {
    if (p + 6 > buf.length) break;
    const sentinel = dv.getUint16(p, true);
    if (sentinel === 0xffff) break;
    const end = dv.getUint32(p + 2, true);
    if (end <= p || end > buf.length) break;
    if (sentinel === 4) {
      let q = p + 6;
      while (q + 6 <= end) {
        const sub = dv.getUint16(q, true);
        const subEnd = dv.getUint32(q + 2, true);
        if (sub === 8) {
          let r = q + 6;
          const out = [];
          try {
            for (let i = 0; i < count; i += 1) {
              const nodeId = dv.getUint16(r, true);
              r += 2;
              const strings = [];
              r = readMaterialBlock(dv, r, strings);
              const texture = strings.find((s) => /^(ch_|wpn_|vi_|pickup_|item_|armor_|health_)/i.test(s))
                || strings.find((s) => /^[a-z0-9_]+$/i.test(s) && !/^(version|common|none|test|maya|shading|material|diffuse|normal|specular)/i.test(s))
                || '';
              out.push({ nodeId, texture });
            }
          } catch {
            return out.length ? out : null;
          }
          return out;
        }
        if (subEnd <= q || subEnd > end) break;
        q = subEnd;
      }
    }
    p = end;
  }
  return null;
}
