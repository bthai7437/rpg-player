/**
 * RTPs (Run Time Packages) the player added to the app.
 *
 * RPG Maker's RTPs are copyrighted, so the app never ships or downloads them.
 * A player who owns one (from an RPG Maker install, Steam or the official free
 * download, installed on a PC) zips its folder and adds it in Settings; every
 * game of that version then uses it.
 *
 *  - XP, VX, VX Ace: packed into the archive mkxp-z reads, where the game page
 *    looks for it (rgss/system/mkxp-z/RTP/<Name>.mkxpz, see runtime/rgss/files.ts).
 *  - 2000, 2003: kept as loose files like a game's (games/<id>/f/...); the
 *    service worker serves them for any file a game doesn't have itself.
 */
import { deleteMeta, getMeta, putMeta } from './db';

export type RtpKind = '2000' | '2003' | 'Standard' | 'RPGVX' | 'RPGVXAce';

export const RTP_LABELS: Readonly<Record<RtpKind, string>> = {
  '2000': 'RPG Maker 2000 RTP',
  '2003': 'RPG Maker 2003 RTP',
  Standard: 'RPG Maker XP RTP',
  RPGVX: 'RPG Maker VX RTP',
  RPGVXAce: 'RPG Maker VX Ace RTP',
};

export function isRm2kRtp(kind: RtpKind): kind is '2000' | '2003' {
  return kind === '2000' || kind === '2003';
}

export interface RtpRecord {
  kind: RtpKind;
  addedAt: number;
  files: number;
  bytes: number;
  /** 2000/2003: the folder its files are kept in (games/<storeId>/), with a manifest under the same id. */
  storeId?: string;
  /** Name of the file it came from. */
  sourceName?: string;
}

const META_KEY = 'rtps';

export async function listRtps(): Promise<RtpRecord[]> {
  const all = (await getMeta<Partial<Record<RtpKind, RtpRecord>>>(META_KEY)) ?? {};
  return Object.values(all).filter((r): r is RtpRecord => !!r);
}

export async function putRtp(rec: RtpRecord): Promise<void> {
  const all = (await getMeta<Partial<Record<RtpKind, RtpRecord>>>(META_KEY)) ?? {};
  all[rec.kind] = rec;
  await putMeta(META_KEY, all);
}

export async function removeRtpRecord(kind: RtpKind): Promise<void> {
  const all = (await getMeta<Partial<Record<RtpKind, RtpRecord>>>(META_KEY)) ?? {};
  delete all[kind];
  if (Object.keys(all).length) await putMeta(META_KEY, all);
  else await deleteMeta(META_KEY);
}

/** Folder names a 2000/2003 RTP has (lower case). */
const RM2K_FOLDERS = new Set([
  'backdrop', 'battle', 'battle2', 'battlecharset', 'battleweapon', 'charset', 'chipset', 'faceset', 'frame',
  'gameover', 'monster', 'movie', 'music', 'panorama', 'picture', 'sound', 'system', 'system2', 'title',
]);
/** Only in the 2003 RTP. */
const RM2K3_FOLDERS = ['battle2', 'battlecharset', 'battleweapon', 'system2'];
/** The folders of an XP/VX/VX Ace RTP (the installer's own files sit next to them). */
const RGSS_FOLDERS = new Set(['graphics', 'audio', 'fonts']);
/** Files only a game has. */
const GAME_FILES = /^(rpg_rt\.ldb|rpg_rt\.lmt|game\.ini|game\.rgssad|game\.rgss2a|game\.rgss3a)$/i;

export interface RtpDetection {
  kind: RtpKind;
  /** Folder in the archive that holds the RTP's folders, with a trailing "/", or "" for the top. */
  root: string;
  /** Paths (as given) of the files to keep, and their path inside the RTP. */
  keep: Array<{ index: number; rel: string }>;
}

export type RtpDetectFailure = { error: 'is-game' | 'not-rtp' };

/** Which RTP an archive holds, from its file paths ("/" separators). */
export function detectRtp(paths: readonly string[]): RtpDetection | RtpDetectFailure {
  // The RTP's folder: the one holding the most files in RTP folders.
  const votes = new Map<string, { rgss: number; rm2k: number }>();
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i].toLowerCase();
      const isRgss = RGSS_FOLDERS.has(seg);
      const isRm2k = RM2K_FOLDERS.has(seg);
      if (!isRgss && !isRm2k) continue;
      const root = parts.slice(0, i).map((s) => `${s}/`).join('');
      const v = votes.get(root) ?? { rgss: 0, rm2k: 0 };
      if (isRgss) v.rgss++;
      if (isRm2k) v.rm2k++;
      votes.set(root, v);
      break;
    }
  }
  let best: { root: string; rgss: number; rm2k: number } | null = null;
  for (const [root, v] of votes) {
    if (!best || Math.max(v.rgss, v.rm2k) > Math.max(best.rgss, best.rm2k)) best = { root, ...v };
  }
  if (!best || Math.max(best.rgss, best.rm2k) < 10) return { error: 'not-rtp' };
  const root = best.root;
  const rootLower = root.toLowerCase();
  const inRoot = paths.map((p, index) => ({ index, rel: p.slice(root.length) })).filter((_, i) => paths[i].toLowerCase().startsWith(rootLower));
  if (inRoot.some((f) => !f.rel.includes('/') && GAME_FILES.test(f.rel))) return { error: 'is-game' };

  const top = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.indexOf('/')).toLowerCase() : '');
  const has = (prefix: string) => inRoot.some((f) => f.rel.toLowerCase().startsWith(prefix));
  if (best.rgss >= best.rm2k) {
    const keep = inRoot.filter((f) => RGSS_FOLDERS.has(top(f.rel)));
    let kind: RtpKind;
    if (has('graphics/autotiles/')) kind = 'Standard';
    else if (has('graphics/tilesets/')) kind = 'RPGVXAce';
    else if (has('graphics/system/tilea1.') || has('graphics/system/iconset.')) kind = 'RPGVX';
    else return { error: 'not-rtp' };
    return { kind, root, keep };
  }
  const keep = inRoot.filter((f) => RM2K_FOLDERS.has(top(f.rel)));
  const kind: RtpKind = RM2K3_FOLDERS.some((d) => has(`${d}/`)) ? '2003' : '2000';
  return { kind, root, keep };
}

/**
 * Which 2000/2003 RTPs a game uses, best first: the one for its version, then
 * the other (the two share most files). A game is taken for 2003 when it has a
 * folder only 2003 games have, or EasyRPG was told it is one.
 */
export function rm2kRtpOrder(gamePaths: readonly string[], engineOption?: string): Array<'2000' | '2003'> {
  const is2003 =
    (engineOption ?? '').startsWith('rpg2k3') ||
    gamePaths.some((p) => {
      const t = p.includes('/') ? p.slice(0, p.indexOf('/')).toLowerCase() : '';
      return RM2K3_FOLDERS.includes(t);
    });
  return is2003 ? ['2003', '2000'] : ['2000', '2003'];
}
