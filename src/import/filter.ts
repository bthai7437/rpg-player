/**
 * Decides which files in an archive belong to the game. PC releases of MV/MZ
 * games carry the NW.js desktop runtime (about 150 MB of .dll/.pak/.exe files)
 * that a browser can't use, so those are left out.
 */
import { isMarkerDll, saveFileName } from '../runtime/easyrpg/game-info';
import { rgssSaveFileName } from '../runtime/rgss/game-ini';
import { basename, extname } from '../shared/paths';

const SKIP_EXTENSIONS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.lib', '.node', '.pak', '.pdb', '.vdf', '.dmg', '.app',
]);

const SKIP_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '__macosx']);

/** NW.js files that sit next to index.html in MZ releases. */
const NWJS_ROOT_FILES = new Set([
  'credits.html',
  'icudtl.dat',
  'natives_blob.bin',
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
  'debug.log',
  'vk_swiftshader_icd.json',
  'notification_helper.exe',
]);

export interface FilterContext {
  /** True when the NW.js runtime sits in the same folder as the game. */
  nwjsAtRoot: boolean;
}

export function makeFilterContext(lowerRelPaths: Iterable<string>): FilterContext {
  for (const p of lowerRelPaths) {
    if (p === 'nw.dll' || p === 'resources.pak' || p === 'icudtl.dat' || p === 'nw.pak') return { nwjsAtRoot: true };
  }
  return { nwjsAtRoot: false };
}

/** `relPath` is relative to the game root. */
export function shouldSkip(relPath: string, ctx: FilterContext): boolean {
  const lower = relPath.toLowerCase();
  if (lower.split('/').some((part) => SKIP_NAMES.has(part))) return true;
  // 2000/2003 games keep a few DLLs whose names EasyRPG checks.
  if (SKIP_EXTENSIONS.has(extname(lower)) && !isMarkerDll(lower)) return true;
  if (ctx.nwjsAtRoot && !lower.includes('/')) {
    if (NWJS_ROOT_FILES.has(lower)) return true;
  }
  if (ctx.nwjsAtRoot && (lower.startsWith('swiftshader/') || lower.startsWith('locales/') && lower.endsWith('.pak'))) {
    return true;
  }
  return false;
}

export type PcSaveKind = 'mv' | 'mz' | 'rm2k' | 'rgss';

/**
 * Recognizes saves made by the PC version: save/file1.rpgsave (MV),
 * save/file1.rmmzsave (MZ), Save01.lsd at the top (2000/2003), Save1.rxdata,
 * Save1.rvdata or Save01.rvdata2 at the top (XP, VX, VX Ace).
 */
export function pcSaveKind(relPath: string): PcSaveKind | null {
  if (saveFileName(relPath)) return 'rm2k';
  if (rgssSaveFileName(relPath)) return 'rgss';
  const lower = relPath.toLowerCase();
  if (!lower.startsWith('save/') || lower.indexOf('/', 5) !== -1) return null;
  const name = basename(lower);
  if (/^(file\d+|global|config)\.rpgsave$/.test(name)) return 'mv';
  if (/^(file\d+|global|config)\.rmmzsave$/.test(name)) return 'mz';
  return null;
}
