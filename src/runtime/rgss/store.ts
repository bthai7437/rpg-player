/** The game page's side of private storage: reading files, and asking the storage worker to write them. */
import { patiently } from '../../shared/opfs';
import type { StoreRequest, StoreResponse } from './store-protocol';

type Pending = {
  resolve: (size: number) => void;
  reject: (e: Error) => void;
  onProgress?: (done: number, total: number) => void;
};

export class StoreError extends Error {
  constructor(message: string, readonly status?: number, readonly quota = false) {
    super(message);
  }
}

/** Runs requests in the storage worker (src/runtime/rgss/store-worker.ts, built to /rgss/storage.js). */
export class StoreWorker {
  private readonly worker = new Worker('/rgss/storage.js');
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor() {
    this.worker.onmessage = (e: MessageEvent<StoreResponse>) => {
      const m = e.data;
      const p = this.pending.get(m.id);
      if (!p) return;
      if (m.type === 'progress') p.onProgress?.(m.done, m.total);
      else {
        this.pending.delete(m.id);
        if (m.type === 'done') p.resolve(m.size);
        else p.reject(new StoreError(m.message, m.status, m.quota));
      }
    };
    this.worker.onerror = (e) => {
      for (const p of this.pending.values()) p.reject(new StoreError(e.message || 'The storage helper stopped.'));
      this.pending.clear();
    };
  }

  run(req: DistributiveOmit<StoreRequest, 'id'>, onProgress?: (done: number, total: number) => void): Promise<number> {
    const id = this.nextId++;
    return new Promise<number>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ ...req, id } as StoreRequest);
    });
  }

  close(): void {
    this.worker.terminate();
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

async function dirAt(path: string[]): Promise<FileSystemDirectoryHandle | null> {
  try {
    let dir = await patiently(() => navigator.storage.getDirectory());
    for (const part of path) {
      const parent = dir;
      dir = await patiently(() => parent.getDirectoryHandle(part));
    }
    return dir;
  } catch (e) {
    if ((e as DOMException)?.name === 'NotFoundError' || (e as DOMException)?.name === 'TypeMismatchError') return null;
    throw e;
  }
}

/** A file in private storage, or null when it isn't there. */
export async function storedFile(path: string[]): Promise<File | null> {
  const dir = await dirAt(path.slice(0, -1));
  if (!dir) return null;
  try {
    const fh = await patiently(() => dir.getFileHandle(path[path.length - 1]));
    return await patiently(() => fh.getFile());
  } catch (e) {
    if ((e as DOMException)?.name === 'NotFoundError' || (e as DOMException)?.name === 'TypeMismatchError') return null;
    throw e;
  }
}

export async function storedJson<T>(path: string[]): Promise<T | null> {
  const file = await storedFile(path);
  if (!file) return null;
  try {
    return JSON.parse(await file.text()) as T;
  } catch {
    return null;
  }
}

/** Names of the folders inside a folder in private storage. */
export async function storedFolders(path: string[]): Promise<string[]> {
  const dir = await dirAt(path);
  if (!dir) return [];
  const names: string[] = [];
  for await (const [name, handle] of (dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
    if (handle.kind === 'directory') names.push(name);
  }
  return names;
}
