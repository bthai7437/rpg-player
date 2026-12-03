/**
 * The app's IndexedDB database. Used by the app page, the import worker, the
 * service worker and the game shim, so it only uses APIs all of them have.
 *
 * Stores:
 *   games      GameRecord, key = id
 *   manifests  GameManifest, key = id
 *   kv         SaveEntry, key = [gameId, area, key]  (game saves)
 *   meta       anything, key = string                (app settings)
 */
import type { GameManifest, GameRecord, SaveArea, SaveEntry } from './types';

export const DB_NAME = 'rpg-player';
export const DB_VERSION = 1;

/** Lets the game shim open the database with the original, unpatched indexedDB.open. */
export type DbOpener = (name: string, version: number) => IDBOpenDBRequest;

let dbPromise: Promise<IDBDatabase> | null = null;
let defaultOpener: DbOpener | undefined;

/** Makes every later openDB() call use this opener (the game shim needs the real one). */
export function setDbOpener(opener: DbOpener): void {
  defaultOpener = opener;
}

export function openDB(opener: DbOpener | undefined = defaultOpener): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const p = new Promise<IDBDatabase>((resolve, reject) => {
    const req = opener ? opener(DB_NAME, DB_VERSION) : indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('games')) db.createObjectStore('games', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('manifests')) db.createObjectStore('manifests', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error('Could not open the database'));
    };
  });
  dbPromise = p;
  return p;
}

export function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
}

async function store(name: string, mode: IDBTransactionMode = 'readonly'): Promise<IDBObjectStore> {
  const db = await openDB();
  return db.transaction(name, mode).objectStore(name);
}

// ---- games ----

export async function getGame(id: string): Promise<GameRecord | undefined> {
  return reqToPromise((await store('games')).get(id));
}

export async function listGames(): Promise<GameRecord[]> {
  return reqToPromise((await store('games')).getAll());
}

export async function putGame(rec: GameRecord): Promise<void> {
  // Never save a cover Blob: Safari loses its data when a record holding a Blob
  // read from IndexedDB is saved again (see app/covers.ts). The library turns
  // older covers into bytes first; this catches any other path, in place, so the
  // caller's copy doesn't keep a Blob whose file this save deletes.
  if (typeof Blob !== 'undefined' && rec.cover instanceof Blob) {
    const bytes = await rec.cover.arrayBuffer().catch(() => null);
    if (bytes?.byteLength) {
      rec.cover = bytes;
    } else {
      delete rec.cover;
      delete rec.coverFit;
    }
  }
  const s = await store('games', 'readwrite');
  await reqToPromise(s.put(rec));
}

// ---- manifests ----

export async function getManifest(id: string): Promise<GameManifest | undefined> {
  return reqToPromise((await store('manifests')).get(id));
}

export async function putManifest(m: GameManifest): Promise<void> {
  const s = await store('manifests', 'readwrite');
  await reqToPromise(s.put(m));
}

// ---- saves (kv) ----

export function saveRange(gameId: string, area?: SaveArea): IDBKeyRange {
  // Arrays sort after strings in IndexedDB, so [..., []] is above every string key.
  return area
    ? IDBKeyRange.bound([gameId, area], [gameId, area, []])
    : IDBKeyRange.bound([gameId], [gameId, []]);
}

export interface SaveRow {
  area: SaveArea;
  key: string;
  entry: SaveEntry;
}

export async function getSaves(gameId: string, area?: SaveArea): Promise<SaveRow[]> {
  const db = await openDB();
  const tx = db.transaction('kv', 'readonly');
  const s = tx.objectStore('kv');
  const range = saveRange(gameId, area);
  const [keys, values] = await Promise.all([
    reqToPromise(s.getAllKeys(range)),
    reqToPromise(s.getAll(range)),
  ]);
  return keys.map((k, i) => {
    const [, a, key] = k as [string, SaveArea, string];
    return { area: a, key, entry: values[i] as SaveEntry };
  });
}

export async function putSave(gameId: string, area: SaveArea, key: string, value: unknown): Promise<void> {
  const db = await openDB();
  const tx = db.transaction('kv', 'readwrite');
  tx.objectStore('kv').put({ v: value, t: Date.now() } satisfies SaveEntry, [gameId, area, key]);
  await txDone(tx);
}

export async function deleteSave(gameId: string, area: SaveArea, key: string): Promise<void> {
  const db = await openDB();
  const tx = db.transaction('kv', 'readwrite');
  tx.objectStore('kv').delete([gameId, area, key]);
  await txDone(tx);
}

export interface SaveChange {
  area: SaveArea;
  key: string;
  /** null deletes the value. */
  entry: SaveEntry | null;
}

/** Writes several changes in one transaction: all of them land, or none. */
export async function applySaveChanges(gameId: string, changes: readonly SaveChange[]): Promise<void> {
  if (changes.length === 0) return;
  const db = await openDB();
  const tx = db.transaction('kv', 'readwrite');
  const s = tx.objectStore('kv');
  try {
    for (const c of changes) {
      if (c.entry) s.put(c.entry, [gameId, c.area, c.key]);
      else s.delete([gameId, c.area, c.key]);
    }
  } catch (e) {
    // A value that can't be stored: without this, the changes queued before it would still land.
    abortQuietly(tx);
    throw e;
  }
  await txDone(tx);
}

/** Replaces all of a game's saves with `rows` in one transaction: on any error the old saves stay. */
export async function replaceSaves(gameId: string, rows: ReadonlyArray<{ area: SaveArea; key: string; value: unknown }>): Promise<void> {
  const db = await openDB();
  const tx = db.transaction('kv', 'readwrite');
  const s = tx.objectStore('kv');
  try {
    s.delete(saveRange(gameId));
    const t = Date.now();
    for (const r of rows) s.put({ v: r.value, t } satisfies SaveEntry, [gameId, r.area, r.key]);
  } catch (e) {
    // A row that can't be stored (a bad key or value): undo the delete, or the old saves would be gone.
    abortQuietly(tx);
    throw e;
  }
  await txDone(tx);
}

function abortQuietly(tx: IDBTransaction): void {
  try {
    tx.abort();
  } catch {
    // already finished
  }
}

export async function clearSaves(gameId: string, area?: SaveArea): Promise<void> {
  const db = await openDB();
  const tx = db.transaction('kv', 'readwrite');
  tx.objectStore('kv').delete(saveRange(gameId, area));
  await txDone(tx);
}

/** Removes a game's library entry, file list and saves (files in OPFS are removed separately). */
export async function deleteGameRecords(gameId: string): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(['games', 'manifests', 'kv'], 'readwrite');
  tx.objectStore('games').delete(gameId);
  tx.objectStore('manifests').delete(gameId);
  tx.objectStore('kv').delete(saveRange(gameId));
  await txDone(tx);
}

// ---- meta ----

export async function getMeta<T>(key: string): Promise<T | undefined> {
  return reqToPromise((await store('meta')).get(key)) as Promise<T | undefined>;
}

export async function deleteMeta(key: string): Promise<void> {
  const s = await store('meta', 'readwrite');
  await reqToPromise(s.delete(key));
}

/**
 * Reads a setting, changes it and writes it back in one transaction, so two
 * changes at once (another tab, the service worker) can't undo each other.
 * `change` returns the new value, or undefined to remove the setting.
 */
export async function updateMeta<T>(key: string, change: (old: T | undefined) => T | undefined): Promise<void> {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  const s = tx.objectStore('meta');
  const get = s.get(key);
  get.onsuccess = () => {
    try {
      const next = change(get.result as T | undefined);
      if (next === undefined) s.delete(key);
      else s.put(next, key);
    } catch {
      abortQuietly(tx);
    }
  };
  await txDone(tx);
}

export async function putMeta(key: string, value: unknown): Promise<void> {
  const s = await store('meta', 'readwrite');
  await reqToPromise(s.put(value, key));
}
