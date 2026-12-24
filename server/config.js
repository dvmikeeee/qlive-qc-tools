import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(here, '..');
export const CLIENT_DIR = path.join(ROOT, 'client');
export const STORAGE_DIR = process.env.QLIVE_STORAGE
  ? path.resolve(ROOT, process.env.QLIVE_STORAGE)
  : path.join(ROOT, 'storage');

export const MAPS_DIR = path.join(STORAGE_DIR, 'maps');
export const BSP_DIR = path.join(MAPS_DIR, 'bsp');
export const DEMOS_DIR = path.join(STORAGE_DIR, 'demos');
export const MODELS_DIR = path.join(STORAGE_DIR, 'models');

// Единственный разрешённый внешний путь — установка игры (см. AGENTS.md).
// Для переносимой сборки: если рядом есть game/baseq3, он имеет приоритет.
const bundledGame = path.join(ROOT, 'game');
const defaultGame = fs.existsSync(path.join(bundledGame, 'baseq3'))
  ? bundledGame
  : 'D:\\SteamLibrary\\steamapps\\common\\Quake Live';
export const GAME_DIR = path.resolve(process.env.QL_GAME_DIR || defaultGame);
export const BASEQ3_DIR = path.join(GAME_DIR, 'baseq3');

// Распакованный архив Quake Champions.
export const QC_DIR = path.resolve(process.env.QL_QC_DIR || 'D:\\QC');

export const PORT = Number(process.env.PORT || 3000);
export const API_PORT = Number(process.env.API_PORT || 4000);
/** Email verification can be disabled for private/local deployments. */
export const EMAIL_VERIFICATION = !/^(0|false|off|no)$/i.test(String(process.env.EMAIL_VERIFICATION ?? 'on'));

export const CLIENT_ORIGINS = String(
  process.env.CLIENT_ORIGIN || 'http://localhost:3000,http://127.0.0.1:3000',
)
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const sameSite = String(process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
export const COOKIE_SAMESITE = ['lax', 'strict', 'none'].includes(sameSite) ? sameSite : 'lax';
export const COOKIE_SECURE = process.env.COOKIE_SECURE
  ? String(process.env.COOKIE_SECURE).toLowerCase() === 'true'
  : COOKIE_SAMESITE === 'none';

export const GAMETYPE_LABELS = {
  duel: 'Duel',
  tdm: 'TDM',
  ca: 'Clan Arena',
  ctf: 'CTF',
  ffa: 'FFA',
  race: 'Race',
  oneflag: 'One Flag',
  harvester: 'Harvester',
  domination: 'Domination',
  dom: 'Domination',
  attackdefense: 'Attack & Defend',
  ad: 'Attack & Defend',
  redrover: 'Red Rover',
  freezetag: 'Freeze Tag',
  ft: 'Freeze Tag',
  quadrordamage: 'Quad Hog',
};

export const GAMETYPE_ORDER = [
  'duel',
  'tdm',
  'ca',
  'ctf',
  'ffa',
  'oneflag',
  'race',
  'harvester',
  'domination',
  'dom',
  'attackdefense',
  'ad',
  'redrover',
  'freezetag',
  'ft',
  'quadrordamage',
];
