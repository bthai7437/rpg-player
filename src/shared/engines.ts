import type { Engine } from './types';

/** Files that identify each RPG Maker version, relative to the game folder (lower case). */
const SIGNATURES: ReadonlyArray<{ engine: Engine; file: string }> = [
  { engine: 'mz', file: 'js/rmmz_core.js' },
  { engine: 'mv', file: 'js/rpg_core.js' },
  { engine: 'rm2k', file: 'rpg_rt.ldb' },
  { engine: 'vxace', file: 'game.rgss3a' },
  { engine: 'vxace', file: 'data/scripts.rvdata2' },
  { engine: 'vx', file: 'game.rgss2a' },
  { engine: 'vx', file: 'data/scripts.rvdata' },
  { engine: 'xp', file: 'game.rgssad' },
  { engine: 'xp', file: 'data/scripts.rxdata' },
];

const PRIORITY: Engine[] = ['mz', 'mv', 'rm2k', 'vxace', 'vx', 'xp'];

export interface Detection {
  engine: Engine;
  /** Folder inside the archive that holds the game, with trailing "/", or "" for the top. */
  root: string;
  /** Entry page relative to root (original letter case), for MV/MZ. */
  entry?: string;
  /** Why nothing was found, when engine is "unknown". */
  hint?: 'nested-archive' | 'exe-only' | 'nothing';
  /** Name of the inner archive, for the "nested-archive" hint. */
  innerArchive?: string;
}

interface Candidate {
  engine: Engine;
  root: string;
  depth: number;
}

/**
 * Finds the game inside an archive from its file list alone, before anything
 * is unpacked. `paths` are normalized relative paths ("/" separators).
 */
export function detectEngine(paths: readonly string[]): Detection {
  const lowerToOriginal = new Map<string, string>();
  for (const p of paths) lowerToOriginal.set(p.toLowerCase(), p);

  const candidates: Candidate[] = [];
  for (const [lower, original] of lowerToOriginal) {
    for (const sig of SIGNATURES) {
      if (lower === sig.file || lower.endsWith('/' + sig.file)) {
        const root = original.slice(0, original.length - sig.file.length);
        candidates.push({ engine: sig.engine, root, depth: depthOf(root) });
      }
    }
    // XP/VX/VX Ace games whose program was renamed have their archive under that name ("Hero.rgss3a").
    const rgss = /\.(rgssad|rgss2a|rgss3a)$/.exec(lower);
    if (rgss) {
      const root = original.slice(0, original.lastIndexOf('/') + 1);
      const engine: Engine = rgss[1] === 'rgss3a' ? 'vxace' : rgss[1] === 'rgss2a' ? 'vx' : 'xp';
      candidates.push({ engine, root, depth: depthOf(root) + 0.25 });
    }
    // MV/MZ games whose core scripts were renamed or merged still have these.
    if (lower === 'data/system.json' || lower.endsWith('/data/system.json')) {
      const root = original.slice(0, original.length - 'data/system.json'.length);
      const r = root.toLowerCase();
      if (lowerToOriginal.has(r + 'index.html')) {
        const mzHints = ['js/libs/effekseer.min.js', 'js/libs/pako.min.js', 'css/game.css'];
        const engine: Engine = mzHints.some((h) => lowerToOriginal.has(r + h)) ? 'mz' : 'mv';
        candidates.push({ engine, root, depth: depthOf(root) + 0.5 });
      }
    }
  }

  if (candidates.length === 0) {
    const inner = paths.find((p) => /\.(zip|rar|7z)$/i.test(p));
    if (inner) return { engine: 'unknown', root: '', hint: 'nested-archive', innerArchive: inner };
    if (paths.some((p) => /\.exe$/i.test(p))) return { engine: 'unknown', root: '', hint: 'exe-only' };
    return { engine: 'unknown', root: '', hint: 'nothing' };
  }

  candidates.sort((a, b) => a.depth - b.depth || PRIORITY.indexOf(a.engine) - PRIORITY.indexOf(b.engine));
  const best = candidates[0];
  const result: Detection = { engine: best.engine, root: best.root };
  if (best.engine === 'mv' || best.engine === 'mz') {
    const entry = lowerToOriginal.get(best.root.toLowerCase() + 'index.html');
    if (entry) result.entry = entry.slice(best.root.length);
  }
  return result;
}

function depthOf(root: string): number {
  return root === '' ? 0 : root.split('/').length - 1;
}
