/** Which RPG Maker version a game was made with. */
export type Engine =
  | 'mv'
  | 'mz'
  | 'rm2k' // RPG Maker 2000 or 2003 (EasyRPG tells them apart at runtime)
  | 'xp'
  | 'vx'
  | 'vxace'
  | 'unknown';

export const ENGINE_LABELS: Record<Engine, string> = {
  mv: 'RPG Maker MV',
  mz: 'RPG Maker MZ',
  rm2k: 'RPG Maker 2000/2003',
  xp: 'RPG Maker XP',
  vx: 'RPG Maker VX',
  vxace: 'RPG Maker VX Ace',
  unknown: 'Unknown',
};

/** Engines this build can actually run. */
export const PLAYABLE_ENGINES: readonly Engine[] = ['mv', 'mz', 'rm2k', 'xp', 'vx', 'vxace'];

/** XP, VX and VX Ace: RGSS games, which run on mkxp-z through the PC (see src/runtime/rgss). */
export const RGSS_ENGINES: readonly Engine[] = ['xp', 'vx', 'vxace'];

export function isRgss(engine: Engine): engine is 'xp' | 'vx' | 'vxace' {
  return engine === 'xp' || engine === 'vx' || engine === 'vxace';
}

/** One imported game, as listed in the library. Stored in IndexedDB "games". */
export interface GameRecord {
  id: string;
  title: string;
  engine: Engine;
  /** Engine version read from the game's core script, e.g. "1.6.1". */
  engineVersion?: string;
  addedAt: number;
  lastPlayedAt?: number;
  sizeBytes: number;
  fileCount: number;
  /** Entry page relative to the game root, normally "index.html". */
  entry: string;
  /**
   * Small cover image made from the title screen: JPEG bytes. Older versions
   * stored a Blob, which Safari can lose when the record is saved again; the
   * library turns those into bytes (see app/covers.ts).
   */
  cover?: ArrayBuffer | Blob;
  /** "contain" when the cover is only the game's icon rather than a title screen. */
  coverFit?: 'cover' | 'contain';
  /** The archive the game came from. */
  sourceName?: string;
  /** MZ's own game id ($dataSystem.advanced.gameId), used in its save keys. */
  mzGameId?: number;
  encrypted?: { images: boolean; audio: boolean };
  warnings?: string[];
  /**
   * Run the game as its PC release would (NW.js stand-in: file access,
   * window and process). Undefined means on, the default for MV and MZ.
   */
  nwjs?: boolean;
  /**
   * Short code worked out from all the game's files (see app/link/fingerprint.ts):
   * the same on two devices only when they have the same files. Set when first needed.
   */
  fingerprint?: string;
  /** 2000/2003 games: EasyRPG options, e.g. { encoding: "932" } for Japanese text (see runtime/easyrpg). */
  easyrpg?: { encoding?: string; engine?: string };
}

/** The list of files in a game. Stored in IndexedDB "manifests". */
export interface GameManifest {
  id: string;
  /** Paths relative to the game root: "/" separators, NFC, original letter case. */
  paths: string[];
  sizes: number[];
}

/**
 * Where a saved value lives: MV localStorage ("ls"), MZ localforage ("lf"),
 * or a file the game wrote through the PC stand-in ("fs", keyed by full path).
 */
export type SaveArea = 'ls' | 'lf' | 'fs';

/** One saved value. Stored in IndexedDB "kv" under the key [gameId, area, key]. */
export interface SaveEntry {
  v: unknown;
  /** Last change time (ms since 1970). */
  t: number;
}
