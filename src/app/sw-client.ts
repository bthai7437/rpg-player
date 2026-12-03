/** Registers the service worker, offers app updates, and answers its requests. */
import { GameFileReader } from '../shared/opfs';
import { toast } from './dialogs';

type Listener = (data: { gameId: string; path: string }) => void;
const missingListeners = new Set<Listener>();

/** Called when a game asks for a file it doesn't have (helps explain broken games). */
export function onMissingFile(fn: Listener): () => void {
  missingListeners.add(fn);
  return () => missingListeners.delete(fn);
}

let updateWaiting: ServiceWorker | null = null;
let suppressUpdatePrompt = false;

/** The player hides the update prompt so it never interrupts a game. */
export function setUpdatePromptSuppressed(v: boolean): void {
  suppressUpdatePrompt = v;
  if (!v && updateWaiting) offerUpdate(updateWaiting);
}

function offerUpdate(sw: ServiceWorker) {
  updateWaiting = sw;
  if (suppressUpdatePrompt) return;
  toast('A new version of the app is ready.', {
    timeout: 0,
    action: { label: 'Update', onClick: () => sw.postMessage({ type: 'skip-waiting' }) },
  });
}

let registrationFailed: (reason: string) => void = () => {};
const failure = new Promise<string>((resolve) => {
  registrationFailed = resolve;
});

/**
 * Waits until the service worker can serve game files. Resolves to an error
 * message instead if the browser refused it (private browsing, some embedded
 * browsers) or it doesn't start in time.
 */
export async function serviceWorkerReady(timeoutMs = 20000): Promise<string | null> {
  if (!('serviceWorker' in navigator)) return "This browser doesn't support the offline helper (service worker) the app needs.";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    navigator.serviceWorker.ready.then(() => null),
    failure,
    new Promise<string>((r) => {
      timer = setTimeout(() => r('The app\'s offline helper (service worker) did not start.'), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  return result;
}

export async function startServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloading) {
      reloading = true;
      location.reload();
    }
  });
  navigator.serviceWorker.addEventListener('message', onMessage);
  navigator.serviceWorker.startMessages();

  let reg: ServiceWorkerRegistration;
  try {
    reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch (e) {
    registrationFailed(`This browser blocked the app's offline helper (service worker), which games need to run. Private browsing and some in-app browsers do this. (${(e as Error)?.message ?? e})`);
    throw e;
  }
  const watch = (sw: ServiceWorker | null) => {
    if (!sw) return;
    sw.addEventListener('statechange', () => {
      if (sw.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(sw);
    });
  };
  if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);
  watch(reg.installing);
  reg.addEventListener('updatefound', () => watch(reg.installing));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reg.update().catch(() => {});
  });
  return reg;
}

const readers = new Map<string, GameFileReader>();

async function onMessage(e: MessageEvent) {
  const d = e.data;
  if (d?.type === 'opfs-read') {
    // The service worker can't open private storage in this browser; read it here.
    const port = e.ports[0];
    try {
      let r = readers.get(d.gameId);
      if (!r) readers.set(d.gameId, (r = new GameFileReader(d.gameId)));
      port.postMessage({ file: await r.read(d.index) });
    } catch (err) {
      port.postMessage({ error: String((err as Error)?.message ?? err) });
    }
  } else if (d?.type === 'missing-file') {
    for (const fn of missingListeners) fn(d);
  }
}

/** Tells the service worker to drop what it remembers about a game. */
export function forgetGameInWorker(gameId: string): void {
  readers.delete(gameId);
  navigator.serviceWorker?.controller?.postMessage({ type: 'forget-game', gameId });
}

export async function workerInfo(): Promise<{ version: string; relay: boolean } | null> {
  const sw = navigator.serviceWorker?.controller;
  if (!sw) return null;
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 2000);
    ch.port1.onmessage = (e) => {
      clearTimeout(timer);
      resolve(e.data);
    };
    sw.postMessage({ type: 'version' }, [ch.port2]);
  });
}

/** Tells the service worker that the RTPs changed (one was added or removed). */
export function forgetRtpsInWorker(): void {
  navigator.serviceWorker?.controller?.postMessage({ type: 'forget-rtps' });
}
