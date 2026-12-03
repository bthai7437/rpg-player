/**
 * Helpers for the service worker's offline copy of the app (the "shell") and
 * for the headers it adds to game pages. Kept apart from sw.ts so tests can
 * use them.
 */

/**
 * A copy of `res` that doesn't remember being redirected. Some hosts (Cloudflare
 * Pages) answer /index.html with a redirect to /; browsers refuse to show a
 * redirected response from the service worker as a page, so the offline copy
 * must not keep that flag.
 */
export async function unredirected(res: Response): Promise<Response> {
  if (!res.redirected) return res;
  const body = await res.arrayBuffer();
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Content Security Policy for everything under /play/ (the games). Games may
 * run their own scripts (inline and eval included) and load anything from this
 * site, but can't load code from other sites, can't be framed by other sites,
 * can't submit forms anywhere, and can't make requests to other sites (fetch,
 * XHR, WebSocket, beacons, images, media).
 *
 * This makes carrying data out hard, not impossible. No policy can stop a page
 * from navigating to another site with data in the address, and games share
 * the app's address, so a determined game can reach the app's window to do
 * it. The game frame's sandbox (src/app/player.ts) blocks the direct routes;
 * the app's "only add games you trust" warning covers the rest.
 */
export const GAME_CSP = [
  "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'",
  "connect-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join('; ');

/** Headers every game response gets. */
export const GAME_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': GAME_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

/** `res` with GAME_HEADERS added (a copy when its headers can't be changed, such as a redirect). */
export function withGameHeaders(res: Response): Response {
  try {
    for (const [name, value] of Object.entries(GAME_HEADERS)) res.headers.set(name, value);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    for (const [name, value] of Object.entries(GAME_HEADERS)) headers.set(name, value);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}
