// How the service worker answers XP/VX/VX Ace paths (src/runtime/rgss/sw-route.ts):
// the game page from the app's offline copy with the isolation headers, the rest from the PC.
import { describe, expect, it } from 'vitest';
import { ISOLATION_HEADERS, RGSS_OFFLINE_FILES, rgssRoute, withIsolation } from '../src/runtime/rgss/sw-route';

const route = (path: string) => rgssRoute(new URL(path, 'https://rpg.example'));

describe('XP/VX/VX Ace paths in the service worker', () => {
  it('answers the game page and its scripts from the offline copy', () => {
    expect(route('/rgss/?game=abc')).toEqual({ kind: 'offline', file: '/rgss/index.html' });
    expect(route('/rgss/index.html')).toEqual({ kind: 'offline', file: '/rgss/index.html' });
    expect(route('/rgss/rgss.js')).toEqual({ kind: 'offline', file: '/rgss/rgss.js' });
    expect(route('/rgss/storage.js')).toEqual({ kind: 'offline', file: '/rgss/storage.js' });
    expect(RGSS_OFFLINE_FILES).toEqual(['/rgss/index.html', '/rgss/rgss.js', '/rgss/storage.js']);
  });

  it('leaves the engine, the RTPs and anything asked of the PC to the network', () => {
    expect(route('/rgss/mkxp-z/mkxp-z_libretro.wasm')).toEqual({ kind: 'network' });
    expect(route('/rgss-rtp/RPGVXAce.mkxpz')).toEqual({ kind: 'network' });
    expect(route('/rgss?game=abc')).toEqual({ kind: 'network' });
    expect(route('/rgss/?game=abc&pc=1')).toEqual({ kind: 'network' });
    expect(route('/rgss/?pc=1')).toEqual({ kind: 'network' });
  });

  it('ignores other paths', () => {
    for (const p of ['/', '/index.html', '/play/abc/index.html', '/rgssx', '/play/abc/rgss/']) expect(route(p)).toBeNull();
  });

  it('adds the isolation headers and keeps the rest', async () => {
    const res = withIsolation(
      new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html', 'Cross-Origin-Embedder-Policy': 'unsafe-none' } }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html');
    for (const [name, value] of Object.entries(ISOLATION_HEADERS)) expect(res.headers.get(name)).toBe(value);
    expect(res.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
    expect(await res.text()).toBe('<!doctype html>');
  });
});
