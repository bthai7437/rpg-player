/**
 * How the service worker answers an RPG Maker 2000/2003 game (engine "rm2k").
 *
 *   /play/<id>/                          the player page (EasyRPG plus our shim)
 *   /play/<id>/games/default/index.json  the file index, made from the game's file list
 *   /play/<id>/games/default/<path>      the game's own files
 *
 * EasyRPG's web player asks for every file as "games/<game>/<path>" next to
 * its page; with no game name given it uses "default".
 */
import { scriptJson } from '../../sw/inject';
import type { GameManifest, GameRecord } from '../../shared/types';
import { buildIndexJson } from './index-json';

/** Where the official EasyRPG web build lives in the app (public/runtime/easyrpg-player). */
export const PLAYER_DIR = '/runtime/easyrpg-player/';
/** Our script that runs the player inside the page (built from ./shim.ts). */
export const SHIM_SCRIPT = '/runtime/easyrpg.js';

const GAME_PREFIX = 'games/default/';

/** Options passed to the page, for the shim. */
export interface EasyRpgPageConfig {
  /** Extra EasyRPG command-line options, e.g. ["--encoding", "932"]. */
  args: string[];
}

/** The game's index, by the RTP files it was made with. */
const indexCache = new WeakMap<GameManifest, { rtp: readonly string[]; json: string }>();

function indexFor(manifest: GameManifest, rtpPaths: readonly string[]): string {
  const cached = indexCache.get(manifest);
  if (cached?.rtp === rtpPaths) return cached.json;
  const json = buildIndexJson(manifest.paths, new Date(), rtpPaths);
  indexCache.set(manifest, { rtp: rtpPaths, json });
  return json;
}

/**
 * `rel` is the decoded path after /play/<id>/. Returns a response for the
 * page and the index, or the game file path to serve as usual.
 */
export function easyRpgRoute(
  rel: string,
  record: GameRecord,
  manifest: GameManifest,
  bootScript: string,
  /** Files of the RTPs the player added (shared/rtp.ts), for names the game doesn't have. */
  rtpPaths: readonly string[] = [],
): Response | string {
  if (rel === '') {
    return new Response(playerPage(record, bootScript), {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  if (rel.toLowerCase().startsWith(GAME_PREFIX)) {
    const inner = rel.slice(GAME_PREFIX.length);
    if (inner.toLowerCase() === 'index.json') {
      return new Response(indexFor(manifest, rtpPaths), {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }
    return inner;
  }
  return rel;
}

/** Command-line options for this game (text encoding, engine), from its record. */
export function pageConfig(record: GameRecord): EasyRpgPageConfig {
  const args: string[] = [];
  const opts = record.easyrpg;
  if (opts?.encoding) args.push('--encoding', opts.encoding);
  if (opts?.engine) args.push('--engine', opts.engine);
  return { args };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function playerPage(record: GameRecord, bootScript: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(record.title)}</title>
<style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000;touch-action:none;overscroll-behavior:none;
-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}
#canvas{position:absolute;inset:0;width:100%;height:100%;display:block;border:0;outline:none;
image-rendering:pixelated;image-rendering:crisp-edges}
#status{position:absolute;left:0;right:0;bottom:14px;text-align:center;color:#8a8f98;font:14px/1.4 system-ui,-apple-system,sans-serif;pointer-events:none}
img#canvas{object-fit:contain}
</style>
<script src="${escapeHtml(bootScript)}"></script>
<script>window.__RPGP_EASYRPG__=${scriptJson(pageConfig(record))};</script>
<script src="${SHIM_SCRIPT}"></script>
</head>
<body>
<canvas id="canvas" tabindex="-1"></canvas>
<div id="status"></div>
<script src="${PLAYER_DIR}index.js"></script>
</body>
</html>
`;
}
