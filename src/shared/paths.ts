/**
 * Path helpers shared by the import worker, the service worker and the app.
 * Game paths are always relative, use "/" and are NFC-normalized, so that
 * names written on Windows, macOS (NFD) or in Japanese all compare equal.
 */

/**
 * Turns a raw path (from a zip or a URL) into a clean relative path.
 * Returns null if the path tries to leave the game folder ("../..").
 */
export function normalizeRelPath(raw: string): string | null {
  const parts = raw.replace(/\\/g, '/').split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/').normalize('NFC');
}

/** Key used for case-insensitive lookups, like Windows does. */
export function lookupKey(relPath: string): string {
  return relPath.toLowerCase();
}

/** Lower-case extension including the dot, e.g. ".png"; "" if none. */
export function extname(path: string): string {
  const base = basename(path);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot).toLowerCase();
}

/** File name without folders. */
export function basename(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

/** Folder part including the trailing slash, or "" at the top level. */
export function dirname(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(0, slash + 1) : '';
}

/**
 * Decodes the path part of a URL ("img/%E4%B8%BB.png") into a relative path.
 * Bad percent escapes are kept as written instead of throwing.
 */
export function decodeUrlPath(urlPath: string): string | null {
  const decoded = urlPath
    .split('/')
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join('/');
  return normalizeRelPath(decoded);
}

/**
 * Audio alternatives to try when a file is missing. MV asks for .m4a on phones
 * and .ogg elsewhere, but many games ship only one of the two.
 */
const AUDIO_SWAPS: Record<string, string> = {
  '.ogg': '.m4a',
  '.m4a': '.ogg',
  '.rpgmvo': '.rpgmvm',
  '.rpgmvm': '.rpgmvo',
  '.ogg_': '.m4a_',
  '.m4a_': '.ogg_',
};

export function audioAlternative(path: string): string | null {
  const ext = extname(path);
  const swap = AUDIO_SWAPS[ext];
  return swap ? path.slice(0, path.length - ext.length) + swap : null;
}
