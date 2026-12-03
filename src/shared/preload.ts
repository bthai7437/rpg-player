/**
 * Which of a game's files are sent along with it when it starts, so that
 * PC-style code can read them instantly (Node's fs.readFileSync can't wait for
 * private storage). Small config and text files are sent, plus any file the
 * game was seen reading that way before ("learned").
 */
import { extname, lookupKey } from './paths';

/** Files a game reads through the browser (pictures, sound, video, fonts, its own scripts). */
const MEDIA_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico',
  '.ogg', '.m4a', '.mp3', '.wav', '.opus', '.flac', '.aac', '.mid', '.midi',
  '.webm', '.mp4', '.ogv', '.mov', '.avi',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.rpgmvp', '.rpgmvo', '.rpgmvm', '.rpgmvw', '.png_', '.ogg_', '.m4a_',
  '.efkefc', '.efk', '.efkmat', '.efkmodel', '.efkproj',
]);

const SKIP_FOLDERS = ['img/', 'audio/', 'movies/', 'fonts/', 'js/', 'icon/', 'effects/', 'css/'];

export const PRELOAD_LIMITS = {
  /** Largest small file sent without being asked for. */
  smallFile: 32 * 1024,
  /** Total of small files. */
  smallTotal: 512 * 1024,
  smallCount: 96,
  /** Largest learned file. */
  learnedFile: 4 * 1024 * 1024,
  /** Total of learned files. */
  learnedTotal: 16 * 1024 * 1024,
};

export function isMediaPath(path: string): boolean {
  return MEDIA_EXTENSIONS.has(extname(path));
}

/** True for the standard database (data/Actors.json, data/Map001.json…), which the engine loads itself. */
function isEngineData(lower: string): boolean {
  return lower.startsWith('data/') && lower.indexOf('/', 5) === -1 && lower.endsWith('.json');
}

/** Manifest indexes to send with the game, learned files first. */
export function choosePreload(paths: readonly string[], sizes: readonly number[], learned: readonly string[] = []): number[] {
  const index = new Map<string, number>();
  paths.forEach((p, i) => {
    const k = lookupKey(p);
    if (!index.has(k)) index.set(k, i);
  });

  const picked = new Set<number>();
  let learnedBytes = 0;
  for (const p of learned) {
    const i = index.get(lookupKey(p));
    if (i === undefined || picked.has(i)) continue;
    if (sizes[i] > PRELOAD_LIMITS.learnedFile || learnedBytes + sizes[i] > PRELOAD_LIMITS.learnedTotal) continue;
    picked.add(i);
    learnedBytes += sizes[i];
  }

  const small: number[] = [];
  paths.forEach((p, i) => {
    if (picked.has(i) || sizes[i] > PRELOAD_LIMITS.smallFile) return;
    const lower = lookupKey(p);
    if (isMediaPath(lower) || isEngineData(lower) || lower.endsWith('.html') || lower.endsWith('.htm')) return;
    if (SKIP_FOLDERS.some((f) => lower.startsWith(f))) return;
    small.push(i);
  });
  // Shallow and small first: package.json and config files beat deep folders.
  const depth = (i: number) => paths[i].split('/').length;
  small.sort((a, b) => depth(a) - depth(b) || sizes[a] - sizes[b] || a - b);
  let smallBytes = 0;
  let count = 0;
  for (const i of small) {
    if (count >= PRELOAD_LIMITS.smallCount || smallBytes + sizes[i] > PRELOAD_LIMITS.smallTotal) continue;
    picked.add(i);
    smallBytes += sizes[i];
    count++;
  }
  return [...picked];
}
