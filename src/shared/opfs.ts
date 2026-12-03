/**
 * Where game files live in the Origin Private File System (OPFS).
 *
 *   games/<gameId>/f/<shard>/<index>
 *
 * Files are stored under their position in the game's manifest instead of their
 * real names. That sidesteps every naming problem (Japanese names, letter case,
 * characters some file systems reject) and keeps folders small: 1024 per shard.
 */

export const SHARD_SIZE = 1024;

export function shardOf(index: number): string {
  return String(Math.floor(index / SHARD_SIZE));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Runs a storage request, asking again if the browser never answers. Edge and
 * Chrome were seen to drop about one request in two thousand during big
 * imports: the promise just never settles, while asking again works at once.
 * `release` cleans up after an answer that arrives late (e.g. closes a handle).
 */
export async function patiently<T>(request: () => Promise<T>, release: (late: T) => void = () => {}, waitMs = 4000): Promise<T> {
  let lastError: unknown = new Error('The browser storage stopped responding. Close other tabs of the app and try again.');
  for (let attempt = 0; attempt < 4; attempt++) {
    const pending = request();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      pending.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      new Promise<null>((r) => {
        timer = setTimeout(() => r(null), waitMs * (attempt + 1));
      }),
    ]);
    clearTimeout(timer);
    if (outcome === null) {
      pending.then(release, () => {});
      continue;
    }
    if (outcome.ok) return outcome.value;
    lastError = outcome.error;
    // After a lost request, its late answer may hold the file for a moment.
    if (attempt > 0 && (outcome.error as DOMException)?.name === 'NoModificationAllowedError') {
      await sleep(300);
      continue;
    }
    throw outcome.error;
  }
  throw lastError;
}

let rootPromise: Promise<FileSystemDirectoryHandle> | null = null;

export function opfsRoot(): Promise<FileSystemDirectoryHandle> {
  if (!rootPromise) {
    rootPromise = navigator.storage.getDirectory();
    rootPromise.catch(() => {
      rootPromise = null;
    });
  }
  return rootPromise;
}

export async function gamesDir(create = false): Promise<FileSystemDirectoryHandle> {
  const root = await opfsRoot();
  return root.getDirectoryHandle('games', { create });
}

export async function gameDir(gameId: string, create = false): Promise<FileSystemDirectoryHandle> {
  const games = await gamesDir(create);
  return games.getDirectoryHandle(gameId, { create });
}

/** Caches folder handles so serving a file costs one lookup, not five. */
export class GameFileReader {
  private shards = new Map<string, Promise<FileSystemDirectoryHandle>>();

  constructor(private readonly gameId: string) {}

  private shard(index: number): Promise<FileSystemDirectoryHandle> {
    const name = shardOf(index);
    let p = this.shards.get(name);
    if (!p) {
      p = patiently(() => gameDir(this.gameId))
        .then((g) => patiently(() => g.getDirectoryHandle('f')))
        .then((f) => patiently(() => f.getDirectoryHandle(name)));
      p.catch(() => this.shards.delete(name));
      this.shards.set(name, p);
    }
    return p;
  }

  async read(index: number): Promise<File> {
    const dir = await this.shard(index);
    const fh = await patiently(() => dir.getFileHandle(String(index)));
    return patiently(() => fh.getFile());
  }
}

/**
 * Deletes every stored file of a game. Missing folders are fine. Retries for a
 * while, because a just-stopped import may still hold some files open.
 */
export async function removeGameFiles(gameId: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const games = await gamesDir();
      await games.removeEntry(gameId, { recursive: true });
      return;
    } catch (e) {
      const name = (e as DOMException)?.name;
      if (name === 'NotFoundError') return;
      if (attempt >= 8 || (name !== 'NoModificationAllowedError' && name !== 'InvalidModificationError')) throw e;
      await sleep(500 * (attempt + 1));
    }
  }
}

/** Game folders in storage, whether or not the library knows them. */
export async function storedGameIds(): Promise<string[]> {
  const ids: string[] = [];
  try {
    const games = await gamesDir();
    for await (const [name, handle] of games.entries()) if (handle.kind === 'directory') ids.push(name);
  } catch (e) {
    if ((e as DOMException)?.name !== 'NotFoundError') throw e;
  }
  return ids;
}
