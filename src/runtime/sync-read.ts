/**
 * Reading a game file "right now", for Node's fs.readFileSync, which can't wait.
 *
 * Private storage only answers asynchronously, so shortly after the game starts
 * we collect handles to its non-media files in the background. A synchronous
 * request for one of those is then answered by a synchronous request on a blob
 * address, which browsers still allow. Before that list is ready, a synchronous
 * request to the service worker is tried once (some browsers send those through
 * it; Chrome and Edge don't).
 */
import { GameFileReader } from '../shared/opfs';
import { isMediaPath } from '../shared/preload';

function xhrBytes(url: string, fromServiceWorker: boolean): Uint8Array | null {
  try {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, false);
    xhr.overrideMimeType('text/plain; charset=x-user-defined');
    xhr.send();
    const ok = xhr.status === 200 || (!fromServiceWorker && xhr.status === 0);
    if (!ok) return null;
    if (fromServiceWorker && xhr.getResponseHeader('X-RPGP-File') !== '1') return null;
    const text = xhr.responseText;
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  } catch {
    return null;
  }
}

export interface SyncReader {
  /** Collects file handles in the background. */
  warm(): Promise<void>;
  read(index: number): Uint8Array | null;
}

export function createSyncReader(gameId: string, paths: readonly string[], skip: (index: number) => boolean): SyncReader {
  const files = new Map<number, Blob>();
  let serviceWorkerWorks: boolean | undefined;
  let warming: Promise<void> | null = null;

  return {
    warm() {
      warming ??= (async () => {
        const reader = new GameFileReader(gameId);
        const todo: number[] = [];
        paths.forEach((p, i) => {
          if (!skip(i) && !isMediaPath(p)) todo.push(i);
        });
        let next = 0;
        let failures = 0;
        const lane = async () => {
          while (next < todo.length && failures < 5) {
            const i = todo[next++];
            try {
              files.set(i, await reader.read(i));
            } catch {
              failures++;
            }
          }
        };
        await Promise.all([lane(), lane(), lane()]);
      })();
      return warming;
    },
    read(index) {
      const blob = files.get(index);
      if (blob) {
        const url = URL.createObjectURL(blob);
        try {
          const bytes = xhrBytes(url, false);
          if (bytes) return bytes;
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      if (serviceWorkerWorks !== false) {
        const url = `/play/${gameId}/${paths[index].split('/').map(encodeURIComponent).join('/')}`;
        const bytes = xhrBytes(url, true);
        if (bytes) {
          serviceWorkerWorks = true;
          return bytes;
        }
        serviceWorkerWorks ??= false;
      }
      return null;
    },
  };
}
