/**
 * How the service worker (src/sw/sw.ts) answers the XP/VX/VX Ace paths.
 *
 * The game page, its script and its storage worker come from the app's
 * offline copy, sent with the cross-origin isolation headers their engine
 * needs, so these games play without the PC. The engine and the RTPs come
 * from the PC the first time (the page keeps them in private storage), and so
 * does anything asked for with "pc" in its query: the page goes there when a
 * browser won't isolate a page from the offline copy (see page.ts).
 */

/** The game page's files kept offline (scripts/build-extras.mjs puts them in the app's offline copy). */
export const RGSS_OFFLINE_FILES = ['/rgss/index.html', '/rgss/rgss.js', '/rgss/storage.js'];

/** What the engine's shared memory needs (the PC sends the same, server/rgss.mjs). */
export const ISOLATION_HEADERS: Readonly<Record<string, string>> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export type RgssRoute = { kind: 'offline'; file: string } | { kind: 'network' };

/** How to answer a path: from the offline copy, from the network (the PC), or null if it isn't an XP/VX/Ace path. */
export function rgssRoute(url: URL): RgssRoute | null {
  const p = url.pathname;
  if (!(p === '/rgss' || p.startsWith('/rgss/') || p.startsWith('/rgss-rtp/'))) return null;
  if (url.searchParams.has('pc')) return { kind: 'network' };
  const file = p === '/rgss/' ? '/rgss/index.html' : p;
  return RGSS_OFFLINE_FILES.includes(file) ? { kind: 'offline', file } : { kind: 'network' };
}

/** The same response, with the isolation headers. */
export function withIsolation(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) headers.set(name, value);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Answers from the offline copy (`fromCopy`, checked by the service worker), or from the network when there is no good copy. */
export async function serveRgssOffline(req: Request, file: string, fromCopy: (file: string) => Promise<Response | undefined>): Promise<Response> {
  const copy = await fromCopy(file);
  return withIsolation(copy ?? (await fetch(req)));
}
