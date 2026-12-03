/**
 * Decisions for running an XP/VX/VX Ace game: which files go into the game's
 * archive, where everything lives, and what to load into memory. Plain
 * functions, so the tests can check them.
 */
import { rgssSaveFileName } from './game-ini';

/** Bump when the game archive's layout changes, so old ones are rebuilt. */
export const ARCHIVE_VERSION = 1;

/** Private storage (OPFS) paths, from its root. */
export const OPFS = {
  coreDir: ['rgss', 'core'],
  /** mkxp-z looks for RTPs in <system directory>/mkxp-z/RTP/. */
  systemDir: ['rgss', 'system'],
  rtpDir: ['rgss', 'system', 'mkxp-z', 'RTP'],
  /** Notes about downloaded RTPs (kept apart, so mkxp-z never mistakes them for RTPs). */
  rtpInfoDir: ['rgss', 'rtp-info'],
  gameArchive: (gameId: string) => ['games', gameId, 'rgss', 'game.mkxpz'],
  gameArchiveInfo: (gameId: string) => ['games', gameId, 'rgss', 'game.json'],
};

/** Paths inside the engine's own file system. */
export const EMFS = {
  /**
   * Where private storage is mounted, when something is read from it directly.
   * RetroArch creates the folder above it first, and stops if that fails, so
   * it can't sit at the top ("/opfs" stops the engine).
   */
  opfsMount: '/mnt/opfs',
  gameArchive: '/rgss/game/game.mkxpz',
  systemDir: '/rgss/system',
  saveDir: '/rgss/saves',
  stateDir: '/rgss/states',
};

export interface ArchiveFile {
  /** Position in the game's manifest (and so its stored file). */
  index: number;
  /** Path inside the archive. */
  name: string;
  size: number;
}

const ENGINE_ARCHIVES = ['rgssad', 'rgss2a', 'rgss3a'];

/**
 * The files to pack, in manifest order. Windows programs are left out, and so
 * are the PC version's save files (they go to the save folder instead).
 * mkxp-z opens "Game.ini" and "Game.rgssad" (or .rgss2a/.rgss3a) by exact
 * name, so those are renamed when their letter case differs, or when the game's
 * program had another name ("Hero.exe" with "Hero.ini" and "Hero.rgss3a").
 */
export function planGameArchive(paths: readonly string[], sizes: readonly number[]): ArchiveFile[] {
  const root = new Map<string, number>();
  paths.forEach((p, i) => {
    if (!p.includes('/') && !root.has(p.toLowerCase())) root.set(p.toLowerCase(), i);
  });

  let stem = 'game';
  let ini = root.get('game.ini');
  if (ini === undefined) {
    const inis = [...root.keys()].filter((n) => n.endsWith('.ini'));
    const withProgram = inis.find((n) => [...ENGINE_ARCHIVES, 'exe'].some((ext) => root.has(`${n.slice(0, -4)}.${ext}`)));
    const pick = withProgram ?? (inis.length === 1 ? inis[0] : undefined);
    if (pick) {
      ini = root.get(pick);
      stem = pick.slice(0, -4);
    }
  }
  const renames = new Map<number, string>();
  if (ini !== undefined) renames.set(ini, 'Game.ini');
  for (const ext of ENGINE_ARCHIVES) {
    const i = root.get(`${stem}.${ext}`);
    if (i !== undefined) renames.set(i, `Game.${ext}`);
  }

  const used = new Set<string>();
  const files: ArchiveFile[] = [];
  paths.forEach((p, i) => {
    const lower = p.toLowerCase();
    if (lower.endsWith('.exe') || lower.endsWith('.dll')) return;
    if (!p.includes('/') && rgssSaveFileName(p)) return;
    const name = renames.get(i) ?? p;
    if (used.has(name.toLowerCase())) return;
    used.add(name.toLowerCase());
    files.push({ index: i, name, size: sizes[i] ?? 0 });
  });
  return files;
}

/** The PC version's save files at the top of the game folder: [manifest index, save name]. */
export function pcSaveFiles(paths: readonly string[]): Array<[number, string]> {
  const out: Array<[number, string]> = [];
  paths.forEach((p, i) => {
    const name = p.includes('/') ? null : rgssSaveFileName(p);
    if (name) out.push([i, name]);
  });
  return out;
}

export interface MemoryPlan {
  /** Copy the game archive into the engine's memory (fast start) instead of reading it from storage. */
  game: boolean;
  /** Same for the RTPs (all of them, or none). */
  rtps: boolean;
}

export const MEMORY_LIMITS = {
  /** No single archive bigger than this is copied into memory. */
  perArchive: 128 * 1024 * 1024,
  /** Nor more than this in all. */
  total: 192 * 1024 * 1024,
};

/**
 * mkxp-z lists every file in every archive when it starts. Reading archives
 * from private storage costs a round trip per small read, which took 6 s for
 * KNight-Blade on a PC; from memory it is nearly instant. Memory is limited on
 * phones, so only archives that fit the limits go there; the RTPs first, as
 * they hold the most files for their size.
 */
export function planMemory(gameBytes: number, rtpBytes: number, mode: 'auto' | 'all' | 'none' = 'auto', limits = MEMORY_LIMITS): MemoryPlan {
  if (mode === 'all') return { game: true, rtps: true };
  if (mode === 'none') return { game: false, rtps: false };
  let budget = limits.total;
  const rtps = rtpBytes <= limits.perArchive && rtpBytes <= budget;
  if (rtps) budget -= rtpBytes;
  const game = gameBytes <= limits.perArchive && gameBytes <= budget;
  return { game, rtps };
}
