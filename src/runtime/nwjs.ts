/**
 * Makes an MV/MZ game think it runs in NW.js, the desktop runtime its PC
 * release was built for. Many downloaded games are PC releases whose plugins
 * read and write files with Node's "fs", or call the desktop window, and stop
 * with an error in a plain browser.
 *
 * Adds require() with the Node modules these games use (fs, path, os,
 * nw.gui, events, util, buffer…), plus process, Buffer, global and nw. Files
 * come from the game's virtual folder (vfs.ts). Desktop-only features
 * (window size, developer tools, Steam…) quietly do nothing.
 */
import { EventEmitter } from './emitter';
import { Buffer } from './node-buffer';
import { createFs } from './node-fs';
import { createPath } from './node-path';
import { GAME_ROOT, HOME, type GameFs } from './vfs';

export interface NwjsOptions {
  engine: 'mv' | 'mz';
  title: string;
  gameId: string;
  vfs: GameFs;
  /** Leave the game (back to the library). */
  exit(): void;
  /** The game asked to open a web page. */
  openUrl(url: string): void;
}

type AnyFn = (...args: unknown[]) => unknown;

const noop = () => {};

function moduleNotFound(id: string): Error {
  const err = new Error(`Cannot find module '${id}'`);
  (err as Error & { code: string }).code = 'MODULE_NOT_FOUND';
  return err;
}

function notSupported(what: string): Error {
  const err = new Error(`${what} is not available in this app`);
  (err as Error & { code: string }).code = 'ENOSYS';
  return err;
}

export function installNwjs(o: NwjsOptions): void {
  const w = window as unknown as Record<string, unknown>;
  let cwd = GAME_ROOT;
  const path = createPath(() => cwd);
  const fs = createFs(o.vfs);

  const manifest = readJson('package.json') ?? { name: 'game', main: 'index.html' };
  const appName = typeof manifest.name === 'string' && manifest.name ? manifest.name : 'game';
  const versions =
    o.engine === 'mz'
      ? { node: '14.15.4', 'node-webkit': '0.48.4', nw: '0.48.4', chromium: '87.0.4280.88', v8: '8.7.220.31', modules: '83' }
      : { node: '9.11.1', 'node-webkit': '0.29.4', nw: '0.29.4', chromium: '65.0.3325.146', v8: '6.5.254.41', modules: '59' };

  function readJson(rel: string): Record<string, unknown> | null {
    try {
      return JSON.parse(String(fs.readFileSync(`${GAME_ROOT}/${rel}`, 'utf8')).replace(/^﻿/, ''));
    } catch {
      return null;
    }
  }

  // ---- process ----
  const hrtime = (prev?: [number, number]): [number, number] => {
    const t = performance.now();
    let s = Math.floor(t / 1000);
    let ns = Math.floor((t % 1000) * 1e6);
    if (prev) {
      s -= prev[0];
      ns -= prev[1];
      if (ns < 0) {
        s--;
        ns += 1e9;
      }
    }
    return [s, ns];
  };
  hrtime.bigint = () => BigInt(Math.round(performance.now() * 1e6));
  const memory = () => {
    const m = (performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
    const used = m?.usedJSHeapSize ?? 64 * 1024 * 1024;
    const total = m?.totalJSHeapSize ?? 128 * 1024 * 1024;
    return { rss: total, heapTotal: total, heapUsed: used, external: 0, arrayBuffers: 0 };
  };
  const proc = Object.assign(new EventEmitter(), {
    title: 'nw',
    version: `v${versions.node}`,
    versions,
    platform: 'linux',
    arch: 'x64',
    release: { name: 'node' },
    pid: 4242,
    ppid: 1,
    execPath: `${GAME_ROOT}/nw`,
    argv: [`${GAME_ROOT}/nw`],
    argv0: 'nw',
    execArgv: [] as string[],
    env: {
      HOME,
      USERPROFILE: HOME,
      APPDATA: `${HOME}/.config`,
      LOCALAPPDATA: `${HOME}/.local/share`,
      XDG_CONFIG_HOME: `${HOME}/.config`,
      XDG_DATA_HOME: `${HOME}/.local/share`,
      TEMP: '/tmp',
      TMP: '/tmp',
      TMPDIR: '/tmp',
      USER: 'player',
      USERNAME: 'player',
      LANG: `${(navigator.language || 'en-US').replace('-', '_')}.UTF-8`,
      PATH: '/usr/bin:/bin',
    } as Record<string, string>,
    mainModule: { id: '.', filename: `${GAME_ROOT}/index.html`, loaded: true, exports: {}, children: [], paths: [] as string[] },
    features: {},
    config: { variables: {} },
    exitCode: undefined as number | undefined,
    cwd: () => cwd,
    chdir: (dir: string) => {
      cwd = path.resolve(dir);
    },
    exit: () => o.exit(),
    abort: () => o.exit(),
    kill: () => true,
    nextTick: (fn: AnyFn, ...args: unknown[]) => queueMicrotask(() => fn(...args)),
    hrtime,
    uptime: () => performance.now() / 1000,
    memoryUsage: Object.assign(memory, { rss: () => memory().rss }),
    cpuUsage: () => ({ user: 0, system: 0 }),
    resourceUsage: () => ({}),
    umask: () => 0o22,
    getuid: () => 1000,
    getgid: () => 1000,
    geteuid: () => 1000,
    getegid: () => 1000,
    emitWarning: (warning: unknown) => console.warn(warning),
    binding: (name: string) => {
      throw notSupported(`process.binding('${name}')`);
    },
    stdout: { isTTY: false, write: (s: unknown) => (console.log(String(s)), true) },
    stderr: { isTTY: false, write: (s: unknown) => (console.error(String(s)), true) },
    stdin: new EventEmitter(),
  });

  // ---- os ----
  const os = {
    EOL: '\n',
    devNull: '/dev/null',
    constants: { signals: {}, errno: {}, priority: {} },
    platform: () => 'linux',
    type: () => 'Linux',
    release: () => '5.15.0',
    version: () => '#1 SMP',
    arch: () => 'x64',
    machine: () => 'x86_64',
    homedir: () => HOME,
    tmpdir: () => '/tmp',
    hostname: () => 'player',
    endianness: () => 'LE',
    cpus: () =>
      Array.from({ length: navigator.hardwareConcurrency || 4 }, () => ({
        model: 'CPU',
        speed: 2000,
        times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 },
      })),
    availableParallelism: () => navigator.hardwareConcurrency || 4,
    totalmem: () => ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4) * 1024 ** 3,
    freemem: () => 2 * 1024 ** 3,
    loadavg: () => [0, 0, 0],
    uptime: () => Math.floor(performance.now() / 1000),
    networkInterfaces: () => ({}),
    userInfo: () => ({ username: 'player', uid: 1000, gid: 1000, shell: '/bin/sh', homedir: HOME }),
  };

  // ---- nw (the desktop window and app) ----
  const windowMethods = [
    'focus', 'blur', 'show', 'hide', 'minimize', 'maximize', 'unmaximize', 'restore', 'enterFullscreen',
    'leaveFullscreen', 'toggleFullscreen', 'enterKioskMode', 'leaveKioskMode', 'toggleKioskMode', 'setTransparent',
    'setShadow', 'showDevTools', 'closeDevTools', 'setMaximumSize', 'setMinimumSize', 'setResizable',
    'setAlwaysOnTop', 'setVisibleOnAllWorkspaces', 'setShowInTaskbar', 'requestAttention', 'setProgressBar',
    'setBadgeLabel', 'setPosition', 'moveTo', 'moveBy', 'resizeTo', 'resizeBy', 'setInnerWidth', 'setInnerHeight',
    'print', 'eval', 'evalNWBin', 'removeAllListenersOnClose',
  ];
  const makeWindow = (forWindow: unknown) => {
    const win = new EventEmitter() as EventEmitter & Record<string, unknown>;
    let closing = false;
    for (const m of windowMethods) win[m] = noop;
    Object.assign(win, {
      window: forWindow,
      x: 0,
      y: 0,
      title: o.title,
      menu: null,
      isFullscreen: false,
      isKioskMode: false,
      isTransparent: false,
      isAlwaysOnTop: false,
      zoomLevel: 0,
      cookies: { get: noop, getAll: noop, remove: noop, set: noop, onChanged: { addListener: noop } },
      isDevToolsOpen: () => false,
      reload: () => location.reload(),
      reloadIgnoringCache: () => location.reload(),
      reloadDev: () => location.reload(),
      capturePage: (cb?: (data: string) => void) => cb?.(''),
      getPrinters: (cb?: (list: unknown[]) => void) => cb?.([]),
      close(force?: boolean) {
        if (!force && !closing && win.listenerCount('close') > 0) {
          closing = true;
          try {
            win.emit('close');
          } finally {
            closing = false;
          }
          return;
        }
        o.exit();
      },
    });
    Object.defineProperty(win, 'width', { get: () => innerWidth, set: noop, enumerable: true });
    Object.defineProperty(win, 'height', { get: () => innerHeight, set: noop, enumerable: true });
    return win;
  };
  const mainWindow = makeWindow(window);

  class Menu {
    items: unknown[] = [];
    type: string;
    constructor(opts?: { type?: string }) {
      this.type = opts?.type ?? 'contextmenu';
    }
    append(item: unknown) {
      this.items.push(item);
    }
    insert(item: unknown, i: number) {
      this.items.splice(i, 0, item);
    }
    remove(item: unknown) {
      this.items = this.items.filter((x) => x !== item);
    }
    removeAt(i: number) {
      this.items.splice(i, 1);
    }
    popup() {}
    createMacBuiltin() {}
  }
  class MenuItem extends EventEmitter {
    constructor(opts?: Record<string, unknown>) {
      super();
      Object.assign(this, { type: 'normal', label: '', enabled: true, checked: false }, opts);
    }
  }
  class Tray extends EventEmitter {
    constructor(opts?: Record<string, unknown>) {
      super();
      Object.assign(this, opts);
    }
    remove() {}
  }
  class Shortcut extends EventEmitter {
    constructor(opts?: Record<string, unknown>) {
      super();
      Object.assign(this, opts);
    }
  }
  const screen = Object.assign(new EventEmitter(), {
    Init: noop,
    chooseDesktopMedia: noop,
    DesktopCaptureMonitor: Object.assign(new EventEmitter(), { start: noop, stop: noop, started: false, sources: [] }),
    get screens() {
      const bounds = { x: 0, y: 0, width: window.screen.width, height: window.screen.height };
      return [{ id: 0, bounds, work_area: bounds, scaleFactor: devicePixelRatio || 1, isBuiltIn: true, rotation: 0, touchSupport: 0 }];
    },
  });
  const clipboard = {
    get: () => ({
      get: () => '',
      set: (text: unknown) => void navigator.clipboard?.writeText(String(text)).catch(noop),
      clear: noop,
      readAvailableTypes: () => [],
    }),
  };
  const app = Object.assign(new EventEmitter(), {
    argv: [] as string[],
    fullArgv: [] as string[],
    filteredArgv: [] as string[],
    startPath: GAME_ROOT,
    dataPath: `${HOME}/.config/${appName}`,
    manifest,
    quit: () => o.exit(),
    closeAllWindows: () => o.exit(),
    clearCache: noop,
    clearAppCache: noop,
    crashBrowser: noop,
    crashRenderer: noop,
    enableComponent: noop,
    getProxyForURL: () => 'DIRECT',
    setProxyConfig: noop,
    addOriginAccessWhitelistEntry: noop,
    removeOriginAccessWhitelistEntry: noop,
    registerGlobalHotKey: noop,
    unregisterGlobalHotKey: noop,
  });
  const nw: Record<string, unknown> = {
    App: app,
    Window: {
      get: (win?: unknown) => (win === undefined || win === window ? mainWindow : makeWindow(win)),
      getAll: (cb?: (list: unknown[]) => void) => cb?.([mainWindow]),
      open: (_url: string, _opts?: unknown, cb?: (win: unknown) => void) => {
        const child = makeWindow(null);
        if (typeof _opts === 'function') (_opts as (win: unknown) => void)(child);
        else cb?.(child);
        return child;
      },
    },
    Shell: {
      openExternal: (url: unknown) => o.openUrl(String(url)),
      openItem: noop,
      showItemInFolder: noop,
    },
    Screen: screen,
    Menu,
    MenuItem,
    Tray,
    Shortcut,
    Clipboard: clipboard,
    process: proc,
    global: window,
  };

  // ---- Small Node modules ----
  const util = {
    inherits(ctor: AnyFn & { super_?: unknown; prototype: object }, superCtor: AnyFn & { prototype: object }) {
      ctor.super_ = superCtor;
      Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
      Object.setPrototypeOf(ctor, superCtor);
    },
    format(fmt: unknown, ...args: unknown[]) {
      if (typeof fmt !== 'string') return [fmt, ...args].map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      let i = 0;
      const out = fmt.replace(/%[sdifjoO%]/g, (m) => {
        if (m === '%%') return '%';
        if (i >= args.length) return m;
        const a = args[i++];
        if (m === '%d' || m === '%i') return String(parseInt(String(a), 10));
        if (m === '%f') return String(parseFloat(String(a)));
        if (m === '%j' || m === '%o' || m === '%O') return JSON.stringify(a);
        return String(a);
      });
      return [out, ...args.slice(i).map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))].join(' ');
    },
    inspect: (v: unknown) => (typeof v === 'string' ? `'${v}'` : JSON.stringify(v) ?? String(v)),
    promisify: (fn: AnyFn) => (...args: unknown[]) =>
      new Promise((resolve, reject) => fn(...args, (err: unknown, value: unknown) => (err ? reject(err) : resolve(value)))),
    deprecate: (fn: AnyFn) => fn,
    isArray: Array.isArray,
    isBuffer: (v: unknown) => v instanceof Buffer,
    isString: (v: unknown) => typeof v === 'string',
    isNumber: (v: unknown) => typeof v === 'number',
    isFunction: (v: unknown) => typeof v === 'function',
    isObject: (v: unknown) => v !== null && typeof v === 'object',
    TextEncoder,
    TextDecoder,
    types: {
      isDate: (v: unknown) => v instanceof Date,
      isRegExp: (v: unknown) => v instanceof RegExp,
      isPromise: (v: unknown) => v instanceof Promise,
      isTypedArray: (v: unknown) => ArrayBuffer.isView(v) && !(v instanceof DataView),
    },
  };
  const failingChild = (cb?: unknown) => {
    const child = Object.assign(new EventEmitter(), { pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: null, kill: () => false });
    setTimeout(() => {
      const err = notSupported('Running programs');
      if (typeof cb === 'function') cb(err, '', '');
      if (child.listenerCount('error') > 0) child.emit('error', err);
      child.emit('close', 1);
      child.emit('exit', 1);
    }, 0);
    return child;
  };
  const childProcess = {
    exec: (_cmd: string, a?: unknown, b?: unknown) => failingChild(typeof a === 'function' ? a : b),
    execFile: (_f: string, ...rest: unknown[]) => failingChild(rest.find((x) => typeof x === 'function')),
    spawn: () => failingChild(),
    fork: () => failingChild(),
    execSync: () => {
      throw notSupported('Running programs');
    },
    execFileSync: () => {
      throw notSupported('Running programs');
    },
    spawnSync: () => ({ pid: 0, status: 1, error: notSupported('Running programs'), stdout: '', stderr: '' }),
  };
  const url = {
    URL,
    URLSearchParams,
    fileURLToPath: (u: string | URL) => decodeURIComponent(new URL(String(u)).pathname),
    pathToFileURL: (p: string) => new URL(`file://${encodeURI(path.resolve(p))}`),
    parse: (u: string) => {
      try {
        const x = new URL(u);
        return { protocol: x.protocol, host: x.host, hostname: x.hostname, port: x.port, pathname: x.pathname, search: x.search, query: x.search.slice(1), hash: x.hash, href: x.href };
      } catch {
        return { pathname: u, href: u };
      }
    },
    format: (u: { href?: string } | string) => (typeof u === 'string' ? u : u.href ?? ''),
  };

  const randomBytes = (n: number, cb?: (err: unknown, buf: Buffer) => void) => {
    const buf = new Buffer(n);
    for (let i = 0; i < n; i += 65536) crypto.getRandomValues(buf.subarray(i, Math.min(n, i + 65536)));
    if (cb) setTimeout(() => cb(null, buf), 0);
    return buf;
  };
  const nodeCrypto = {
    webcrypto: crypto,
    getRandomValues: crypto.getRandomValues.bind(crypto),
    randomBytes,
    randomUUID: () => crypto.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => ((Math.random() * 16) | 0).toString(16)),
    randomInt: (a: number, b?: number) => {
      const [min, max] = b === undefined ? [0, a] : [a, b];
      return min + Math.floor(Math.random() * (max - min));
    },
    createHash: () => {
      throw notSupported('crypto.createHash');
    },
  };

  const builtins: Record<string, unknown> = {
    crypto: nodeCrypto,
    fs,
    'fs/promises': fs.promises,
    path,
    'path/posix': path,
    os,
    'nw.gui': nw,
    events: Object.assign(EventEmitter, { EventEmitter, default: EventEmitter }),
    buffer: { Buffer, kMaxLength: 2 ** 31 - 1, constants: { MAX_LENGTH: 2 ** 31 - 1 } },
    util,
    process: proc,
    child_process: childProcess,
    url,
    timers: { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate: (fn: AnyFn, ...args: unknown[]) => setTimeout(fn, 0, ...args), clearImmediate: clearTimeout },
    string_decoder: {
      StringDecoder: class {
        private readonly enc: string;
        constructor(enc = 'utf8') {
          this.enc = enc;
        }
        write(b: Uint8Array) {
          return Buffer.from(b).toString(this.enc);
        }
        end(b?: Uint8Array) {
          return b ? this.write(b) : '';
        }
      },
    },
  };

  // ---- require ----
  const loaded = new Map<string, { exports: unknown }>();

  function loadFile(id: string, file: string): unknown {
    const key = file.toLowerCase();
    const cached = loaded.get(key);
    if (cached) return cached.exports;
    if (key.endsWith('.node')) throw moduleNotFound(id);
    let source: string;
    try {
      source = String(fs.readFileSync(file, 'utf8'));
    } catch {
      throw moduleNotFound(id);
    }
    const mod = { id: file, filename: file, loaded: false, exports: {} as unknown, children: [], paths: [], parent: null };
    loaded.set(key, mod);
    try {
      if (key.endsWith('.json')) {
        mod.exports = JSON.parse(source.replace(/^﻿/, ''));
      } else {
        const dir = path.dirname(file);
        const rel = file.startsWith(`${GAME_ROOT}/`) ? file.slice(GAME_ROOT.length + 1) : file;
        const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', 'process', 'global', 'Buffer', `${source}\n//# sourceURL=${location.origin}/play/${o.gameId}/${rel}`);
        fn.call(mod.exports, mod.exports, makeRequire(dir), mod, file, dir, proc, window, Buffer);
      }
    } catch (e) {
      loaded.delete(key);
      throw e;
    }
    mod.loaded = true;
    return mod.exports;
  }

  function resolveFile(id: string, fromDir: string): string | null {
    const base = o.vfs.resolve(path.resolve(fromDir, id));
    for (const candidate of [base, `${base}.js`, `${base}.json`, `${base}/index.js`]) {
      if (o.vfs.stat(candidate)?.kind === 'file') return candidate;
    }
    return null;
  }

  function makeRequire(fromDir: string) {
    const req = (id: unknown) => {
      if (typeof id !== 'string') throw new TypeError('The "id" argument must be of type string');
      const name = id.startsWith('node:') ? id.slice(5) : id;
      if (name in builtins) return builtins[name];
      if (name.startsWith('./') || name.startsWith('../') || name.startsWith('/') || name === '.' || name === '..') {
        const file = resolveFile(name, fromDir);
        if (file) return loadFile(id, file);
      }
      throw moduleNotFound(id);
    };
    req.resolve = (id: string) => {
      const name = id.startsWith('node:') ? id.slice(5) : id;
      if (name in builtins) return name;
      const file = resolveFile(name, fromDir);
      if (!file) throw moduleNotFound(id);
      return file;
    };
    req.cache = {} as Record<string, unknown>;
    req.main = proc.mainModule;
    req.extensions = {};
    return req;
  }

  const require = makeRequire(GAME_ROOT);

  // ---- Globals ----
  w.require = require;
  w.process = proc;
  w.global = window;
  w.nw = nw;
  if (w.Buffer === undefined) w.Buffer = Buffer;
  if (w.__dirname === undefined) w.__dirname = GAME_ROOT;
  if (w.__filename === undefined) w.__filename = `${GAME_ROOT}/index.html`;
  if (typeof w.setImmediate !== 'function') {
    w.setImmediate = (fn: AnyFn, ...args: unknown[]) => setTimeout(fn, 0, ...args);
    w.clearImmediate = (id: number) => clearTimeout(id);
  }
  // The game may have been started with --expose-gc (see its package.json).
  const flags = String(manifest['js-flags'] ?? '');
  if (flags.includes('expose-gc') && typeof w.gc !== 'function') w.gc = noop;
  try {
    const chrome = (w.chrome ??= {}) as Record<string, unknown>;
    const runtime = (chrome.runtime ??= {}) as Record<string, unknown>;
    if (typeof runtime.reload !== 'function') runtime.reload = () => location.reload();
  } catch {
    // not writable; MZ only uses it for F5
  }
}
