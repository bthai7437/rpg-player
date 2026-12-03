/**
 * Node's "path" module (POSIX flavour) for games written for the desktop
 * runtime. Backslashes are accepted as separators too, because these games are
 * mostly made and tested on Windows, where both work.
 */

export interface ParsedPath {
  root: string;
  dir: string;
  base: string;
  ext: string;
  name: string;
}

export interface PathModule {
  sep: '/';
  delimiter: ':';
  normalize(p: string): string;
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
  isAbsolute(p: string): boolean;
  dirname(p: string): string;
  basename(p: string, ext?: string): string;
  extname(p: string): string;
  relative(from: string, to: string): string;
  parse(p: string): ParsedPath;
  format(obj: Partial<ParsedPath>): string;
  toNamespacedPath(p: string): string;
  posix: PathModule;
  win32: PathModule;
}

function check(p: unknown, name = 'path'): string {
  if (typeof p !== 'string') {
    const err = new TypeError(`The "${name}" argument must be of type string. Received ${p === null ? 'null' : typeof p}`);
    (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  return p.replace(/\\/g, '/');
}

/** Resolves "." and ".." in a path without its leading slash. */
function normalizeSegments(p: string, absolute: boolean): string {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (!absolute) out.push('..');
      continue;
    }
    out.push(seg);
  }
  return out.join('/');
}

export function createPath(cwd: () => string): PathModule {
  const normalize = (raw: string): string => {
    const p = check(raw);
    if (p === '') return '.';
    const absolute = p.startsWith('/');
    const trailing = p.endsWith('/');
    let r = normalizeSegments(p, absolute);
    if (r === '' && !absolute) r = '.';
    if (r !== '' && trailing) r += '/';
    return absolute ? '/' + r : r;
  };

  const resolve = (...parts: string[]): string => {
    let resolved = '';
    let absolute = false;
    for (let i = parts.length - 1; i >= -1 && !absolute; i--) {
      const p = i >= 0 ? check(parts[i]) : cwd();
      if (p === '') continue;
      resolved = resolved === '' ? p : `${p}/${resolved}`;
      absolute = p.startsWith('/');
    }
    const r = normalizeSegments(resolved, true);
    return '/' + r;
  };

  const dirname = (raw: string): string => {
    const p = check(raw);
    if (p.length === 0) return '.';
    const hasRoot = p.startsWith('/');
    let end = -1;
    let matchedSlash = true;
    for (let i = p.length - 1; i >= 1; i--) {
      if (p[i] === '/') {
        if (!matchedSlash) {
          end = i;
          break;
        }
      } else {
        matchedSlash = false;
      }
    }
    if (end === -1) return hasRoot ? '/' : '.';
    if (hasRoot && end === 1) return '//';
    return p.slice(0, end);
  };

  const basename = (raw: string, ext?: string): string => {
    const p = check(raw).replace(/\/+$/, '');
    let base = p.slice(p.lastIndexOf('/') + 1);
    if (ext !== undefined && base !== ext && base.endsWith(ext)) base = base.slice(0, base.length - ext.length);
    return base;
  };

  const extname = (raw: string): string => {
    const base = basename(raw);
    const dot = base.lastIndexOf('.');
    if (dot <= 0) return '';
    return base.slice(dot);
  };

  const path: PathModule = {
    sep: '/',
    delimiter: ':',
    normalize,
    join(...parts: string[]) {
      for (const p of parts) check(p);
      const joined = parts.filter((p) => p.length > 0).join('/');
      return joined === '' ? '.' : normalize(joined);
    },
    resolve,
    isAbsolute: (p: string) => check(p).startsWith('/'),
    dirname,
    basename,
    extname,
    relative(from: string, to: string) {
      const a = resolve(from).split('/').filter(Boolean);
      const b = resolve(to).split('/').filter(Boolean);
      let common = 0;
      while (common < a.length && common < b.length && a[common] === b[common]) common++;
      return [...a.slice(common).map(() => '..'), ...b.slice(common)].join('/');
    },
    parse(raw: string): ParsedPath {
      const p = check(raw);
      const root = p.startsWith('/') ? '/' : '';
      const trimmed = p.replace(/\/+$/, '');
      if (trimmed === '') return { root, dir: root, base: '', ext: '', name: '' };
      const base = basename(trimmed);
      const ext = extname(trimmed);
      const dir = trimmed.includes('/') ? dirname(trimmed) : '';
      return { root, dir, base, ext, name: base.slice(0, base.length - ext.length) };
    },
    format(obj: Partial<ParsedPath>) {
      const dir = obj.dir || obj.root || '';
      const base = obj.base || `${obj.name ?? ''}${obj.ext ?? ''}`;
      if (!dir) return base;
      return dir === obj.root ? dir + base : `${dir}/${base}`;
    },
    toNamespacedPath: (p: string) => p,
    posix: undefined as unknown as PathModule,
    win32: undefined as unknown as PathModule,
  };
  path.posix = path;
  path.win32 = path;
  return path;
}
