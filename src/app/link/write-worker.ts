/**
 * Writes a game arriving from a linked device into one file in the app's
 * storage (OPFS), chunk by chunk, so even a big game never has to fit in
 * memory. iPhone Safari only lets workers write such files directly.
 *
 *   { type: 'open', name }   starts (or restarts) link-in/<name>
 *   { type: 'write', data }  adds a chunk
 *   { type: 'close' }        finishes; answers { type: 'closed', size }
 * Any problem answers { type: 'error', message }.
 */

interface SyncHandle {
  write(data: ArrayBufferView | ArrayBuffer, opts?: { at?: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

const scope = self as unknown as {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage(m: unknown): void;
};

let handle: SyncHandle | null = null;
let at = 0;
let failed = false;
let queue: Promise<void> = Promise.resolve();

async function openFile(name: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('link-in', { create: true });
  const fh = await dir.getFileHandle(name, { create: true });
  handle = await (fh as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
  handle.truncate(0);
  at = 0;
  failed = false;
}

scope.onmessage = (e: MessageEvent) => {
  const m = e.data as { type: string; name?: string; data?: ArrayBuffer };
  queue = queue.then(async () => {
    if (failed && m.type !== 'open') return;
    try {
      if (m.type === 'open') {
        handle?.close();
        await openFile(m.name!);
      } else if (m.type === 'write') {
        if (!handle) throw new Error('No file open.');
        at += handle.write(m.data!, { at });
      } else if (m.type === 'close') {
        handle?.flush();
        handle?.close();
        handle = null;
        scope.postMessage({ type: 'closed', size: at });
      }
    } catch (err) {
      failed = true;
      try {
        handle?.close();
      } catch {
        // already closed
      }
      handle = null;
      const message = (err as DOMException)?.name === 'QuotaExceededError' ? 'This device is out of space.' : String((err as Error)?.message ?? err);
      scope.postMessage({ type: 'error', message });
    }
  });
};
