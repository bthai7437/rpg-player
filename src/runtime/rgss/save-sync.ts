/**
 * Keeps an XP/VX/VX Ace game's save folder and the app's save store in step.
 *
 * mkxp-z writes saves into <save directory>/mkxp-z/Saves/<title>/, which here
 * is in the engine's memory. Before the game starts, the stored saves are
 * written there; while it runs, changed files are copied back to the store
 * (area "fs", key "/game/" + their path in that folder, like the PC version
 * keeps them next to Game.ini), so backups, restores and the next start see them.
 */
import { crc32 } from '../../import/crc32';
import { applySaveChanges, getSaves, type SaveChange } from '../../shared/db';
import { SAVE_KEY_PREFIX } from './game-ini';
import type { EmscriptenFS } from './vendor/nostalgist';

/** "/game/Save1.rxdata" -> "Save1.rxdata"; null for keys that aren't files of the save folder. */
export function saveFolderPath(key: string): string | null {
  if (!key.startsWith(SAVE_KEY_PREFIX)) return null;
  const rel = key.slice(SAVE_KEY_PREFIX.length);
  if (!rel || rel.split('/').some((p) => p === '' || p === '.' || p === '..')) return null;
  return rel;
}

/** Stored values may be bytes, a buffer (from a restored backup) or a Blob-less view. */
export function bytesOf(v: unknown): Uint8Array | null {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return null;
}

interface Known {
  size: number;
  mtime: number;
  crc: number;
}

export class SaveSync {
  private readonly known = new Map<string, Known>();
  /** The sync under way, if any (it runs once more when `again` is set). */
  private running: Promise<number> | null = null;
  private again = false;
  /** A folder couldn't be read during the walk under way. */
  private walkFailed = false;
  /** How many syncs in a row each known save's file has been missing. */
  private readonly missed = new Map<string, number>();

  constructor(
    private readonly fs: EmscriptenFS,
    private readonly gameId: string,
    private dir: string,
  ) {}

  get folder(): string {
    return this.dir;
  }

  /** Writes the stored saves into the save folder. Returns how many. */
  async fill(): Promise<number> {
    const rows = await getSaves(this.gameId, 'fs');
    this.fs.mkdirTree(this.dir);
    let n = 0;
    for (const row of rows) {
      const rel = saveFolderPath(row.key);
      const data = bytesOf(row.entry.v);
      if (!rel || !data) continue;
      const full = `${this.dir}/${rel}`;
      this.fs.mkdirTree(full.slice(0, full.lastIndexOf('/')));
      this.fs.writeFile(full, data);
      const st = this.fs.stat(full);
      this.known.set(rel, { size: st.size, mtime: st.mtime, crc: crc32(data) });
      n++;
    }
    return n;
  }

  /** The engine picked another folder than expected (another spelling of the title): move the saves there. */
  moveTo(dir: string): void {
    if (dir === this.dir) return;
    this.fs.mkdirTree(dir);
    const stayed: string[] = [];
    for (const rel of [...this.known.keys()]) {
      const to = `${dir}/${rel}`;
      try {
        if (this.fs.findObject(to)) continue; // the engine already has one there
        this.fs.mkdirTree(to.slice(0, to.lastIndexOf('/')));
        this.fs.rename(`${this.dir}/${rel}`, to);
      } catch (e) {
        console.warn('Could not move a save', rel, e);
        // It stayed behind, where sync() no longer looks. Forgotten here, so
        // sync() doesn't take "not in the folder" as "deleted" and remove the stored copy.
        stayed.push(rel);
      }
    }
    for (const rel of stayed) this.known.delete(rel);
    this.dir = dir;
  }

  private walk(rel: string, visit: (rel: string, full: string) => void): void {
    const full = rel ? `${this.dir}/${rel}` : this.dir;
    let names: string[];
    try {
      names = this.fs.readdir(full);
    } catch {
      this.walkFailed = true;
      return;
    }
    for (const name of names) {
      if (name === '.' || name === '..') continue;
      const childRel = rel ? `${rel}/${name}` : name;
      const child = `${this.dir}/${childRel}`;
      const obj = this.fs.findObject(child);
      if (obj?.isFolder) this.walk(childRel, visit);
      else if (obj) visit(childRel, child);
    }
  }

  /**
   * Copies new and changed files to the save store, and forgets deleted ones.
   * File times only count whole seconds, so files changed in the last few
   * seconds are compared by content too. Returns how many changes were stored.
   * Called while a sync is under way, it asks that one to look once more and
   * waits for it, so "sync, then leave the page" never leaves before the
   * newest save is stored.
   */
  sync(): Promise<number> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = this.run().finally(() => {
      if (this.running === run) this.running = null;
    });
    this.running = run;
    return run;
  }

  private async run(): Promise<number> {
    let stored = 0;
    do {
      this.again = false;
      const changes: SaveChange[] = [];
      const seen = new Set<string>();
      const now = Date.now() / 1000;
      const updates: Array<[string, Known]> = [];
      this.walkFailed = false;
      this.walk('', (rel, full) => {
        seen.add(rel);
        const st = this.fs.stat(full);
        const known = this.known.get(rel);
        if (known && known.size === st.size && known.mtime === st.mtime && now - st.mtime > 3) return;
        const data = this.fs.readFile(full);
        const crc = crc32(data);
        if (known && known.size === data.length && known.crc === crc) {
          known.mtime = st.mtime;
          return;
        }
        updates.push([rel, { size: data.length, mtime: st.mtime, crc }]);
        changes.push({ area: 'fs', key: SAVE_KEY_PREFIX + rel, entry: { v: data.slice(), t: Date.now() } });
      });
      // A stored save is removed only when its file is really gone: not when a
      // folder couldn't be read this time, and only once it was missing twice in a row.
      const gone: string[] = [];
      for (const rel of this.known.keys()) {
        if (seen.has(rel)) this.missed.delete(rel);
        else if (!this.walkFailed) {
          const times = (this.missed.get(rel) ?? 0) + 1;
          if (times >= 2) gone.push(rel);
          else this.missed.set(rel, times);
        }
      }
      for (const rel of gone) changes.push({ area: 'fs', key: SAVE_KEY_PREFIX + rel, entry: null });
      if (changes.length === 0) break;
      await applySaveChanges(this.gameId, changes);
      for (const [rel, k] of updates) this.known.set(rel, k);
      for (const rel of gone) {
        this.known.delete(rel);
        this.missed.delete(rel);
      }
      stored += changes.length;
    } while (this.again);
    return stored;
  }
}
