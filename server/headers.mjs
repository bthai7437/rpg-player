// Security headers the home server sends, the same ones public/_headers sets
// on the hosted site (tests/review-fixes.test.ts checks the two stay equal).
//
// The policy is strict on every page, not only on game pages: games share this
// address, so a game can reach the app's window. If the app's pages allowed
// outside connections, the games' own policy could be sidestepped through them.
export const SITE_CSP =
  "default-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'self'";

export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';

/** On every answer. */
export const SITE_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': SITE_CSP,
  'Permissions-Policy': PERMISSIONS_POLICY,
});

/**
 * Sends a file's bytes and lets go of the file when the connection ends early
 * (a phone that walks out of Wi-Fi mid-download), instead of keeping it open.
 */
export function pipeFile(stream, res) {
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}
