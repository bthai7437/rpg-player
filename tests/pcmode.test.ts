// PC mode: the Node-style path, Buffer and fs stand-ins and the game's virtual folder.
import { describe, expect, it, vi } from 'vitest';
import { base64ToBytes, bytesToBase64, fileToJsonSafe, fromJsonSafe, toJsonSafe } from '../src/shared/encode';
import { choosePreload, PRELOAD_LIMITS } from '../src/shared/preload';
import type { SaveArea } from '../src/shared/types';
import { Buffer } from '../src/runtime/node-buffer';
import { createFs } from '../src/runtime/node-fs';
import { createPath } from '../src/runtime/node-path';
import { GameFs, type AreaMap, type FileData, type SaveCell } from '../src/runtime/vfs';

const path = createPath(() => '/game');

describe('path', () => {
  it('joins, resolves and splits like Node (POSIX)', () => {
    expect(path.join('/game', 'save/', 'file1.rpgsave')).toBe('/game/save/file1.rpgsave');
    expect(path.join('a', '..', '..', 'b')).toBe('../b');
    expect(path.join('')).toBe('.');
    expect(path.resolve('save')).toBe('/game/save');
    expect(path.resolve('/a/b', '../c', './d/')).toBe('/a/c/d');
    expect(path.dirname('/game/index.html')).toBe('/game');
    expect(path.dirname('/game')).toBe('/');
    expect(path.dirname('file')).toBe('.');
    expect(path.basename('/a/b/c.png')).toBe('c.png');
    expect(path.basename('/a/b/c.png', '.png')).toBe('c');
    expect(path.basename('/a/b/')).toBe('b');
    expect(path.extname('a.b.c')).toBe('.c');
    expect(path.extname('.hidden')).toBe('');
    expect(path.extname('index.')).toBe('.');
    expect(path.normalize('/a//b/../c/')).toBe('/a/c/');
    expect(path.relative('/game/data', '/game/img/x.png')).toBe('../img/x.png');
    expect(path.parse('/home/u/file.txt')).toEqual({ root: '/', dir: '/home/u', base: 'file.txt', ext: '.txt', name: 'file' });
    expect(path.format({ dir: '/x', base: 'y.txt' })).toBe('/x/y.txt');
    expect(path.isAbsolute('/x')).toBe(true);
    expect(path.isAbsolute('x')).toBe(false);
  });

  it('accepts Windows-style separators', () => {
    expect(path.join('data', 'Map001.json')).toBe('data/Map001.json');
    expect(path.basename('img\\pictures\\a.png')).toBe('a.png');
    expect(path.join('save\\', 'file1.rpgsave')).toBe('save/file1.rpgsave');
  });

  it('rejects non-strings like Node', () => {
    expect(() => path.join('a', undefined as unknown as string)).toThrow(TypeError);
  });
});

describe('Buffer', () => {
  it('converts between text encodings', () => {
    expect(Buffer.from('héllo').toString()).toBe('héllo');
    expect(Buffer.from('héllo').length).toBe(6);
    expect(Buffer.from('aGVsbG8=', 'base64').toString()).toBe('hello');
    expect(Buffer.from('hello').toString('base64')).toBe('aGVsbG8=');
    expect(Buffer.from('68656c6c6f', 'hex').toString()).toBe('hello');
    expect(Buffer.from('ÿ', 'latin1')[0]).toBe(255);
    expect(new Buffer('aGk=', 'base64').toString()).toBe('hi');
  });

  it('slices without copying and concatenates', () => {
    const b = Buffer.from([1, 2, 3, 4]);
    const s = b.slice(1, 3);
    s[0] = 9;
    expect(b[1]).toBe(9);
    expect(s).toBeInstanceOf(Buffer);
    expect([...Buffer.concat([Buffer.from([1]), Buffer.from([2, 3])])]).toEqual([1, 2, 3]);
    expect(Buffer.isBuffer(b)).toBe(true);
    expect(Buffer.isBuffer(new Uint8Array(1))).toBe(false);
  });

  it('works with JSON.parse like Node (via toString)', () => {
    expect(JSON.parse(Buffer.from('{"a":1}') as unknown as string)).toEqual({ a: 1 });
  });
});

describe('encode', () => {
  it('round-trips base64 for every length', () => {
    for (let n = 0; n < 9; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 97 + 13) & 255);
      const b64 = bytesToBase64(bytes);
      expect(b64).toBe(btoa(String.fromCharCode(...bytes)));
      expect([...base64ToBytes(b64)]).toEqual([...bytes]);
    }
  });

  it('keeps bytes inside JSON', async () => {
    const value = { a: 'x', b: new Uint8Array([0, 255]), c: [new Uint8Array([7]).buffer] };
    const back = fromJsonSafe(JSON.parse(JSON.stringify(await toJsonSafe(value)))) as typeof value;
    expect(back.a).toBe('x');
    expect([...back.b]).toEqual([0, 255]);
    expect([...(back.c[0] as unknown as Uint8Array)]).toEqual([7]);
  });

  it('sends files as text when they are UTF-8, keeping a byte-order mark', () => {
    expect(fileToJsonSafe(new TextEncoder().encode('﻿{"x":1}'))).toBe('﻿{"x":1}');
    expect(fileToJsonSafe(new Uint8Array([0xff, 0xfe, 0x00]))).toEqual({ $rpgpBin: '//4A' });
  });
});

describe('choosePreload', () => {
  const paths = ['package.json', 'img/pictures/a.png', 'data/Map001.json', 'data/Quests.txt', 'js/plugins/x.js', 'locales/en/items.json', 'index.html', 'big.txt'];
  const sizes = [300, 2000, 50000, 1600, 9000, 3000, 2000, PRELOAD_LIMITS.smallFile + 1];

  it('sends small config and text files, not media, scripts or the engine database', () => {
    const picked = choosePreload(paths, sizes).map((i) => paths[i]).sort();
    expect(picked).toEqual(['data/Quests.txt', 'locales/en/items.json', 'package.json']);
  });

  it('adds learned files, whatever they are', () => {
    const picked = choosePreload(paths, sizes, ['DATA/map001.json', 'not/there.txt']).map((i) => paths[i]);
    expect(picked).toContain('data/Map001.json');
  });
});

// ---------------------------------------------------------------------------

interface Setup {
  engine?: 'mv' | 'mz';
  paths?: string[];
  pre?: Record<string, FileData>;
  syncRead?: (index: number, path: string) => Uint8Array | null;
  areas?: Partial<Record<SaveArea, Record<string, unknown>>>;
}

function setup(o: Setup = {}) {
  const paths = o.paths ?? ['index.html', 'package.json', 'data/Map001.json', 'data/System.json', 'img/pictures/Title.png', 'locales/en/items.json', 'save/locale.rpgsave'];
  const sizes = paths.map((p) => p.length * 10);
  const pre = new Map<number, FileData>();
  for (const [p, d] of Object.entries(o.pre ?? {})) pre.set(paths.indexOf(p), d);
  const areas: Record<SaveArea, AreaMap> = { ls: new Map(), lf: new Map(), fs: new Map() };
  for (const [area, values] of Object.entries(o.areas ?? {})) {
    for (const [k, v] of Object.entries(values ?? {})) areas[area as SaveArea].set(k, { v, t: 1 });
  }
  const persisted: Array<[SaveArea, string, unknown]> = [];
  const misses: string[] = [];
  const vfs = new GameFs({
    gameId: 'g1',
    engine: o.engine ?? 'mv',
    mzGameId: 123,
    paths,
    sizes,
    baseTime: 1000,
    pre,
    areas,
    persist: (area, key, cell: SaveCell | null) => persisted.push([area, key, cell ? cell.v : null]),
    syncRead: o.syncRead,
    readAsync: async (i) => new TextEncoder().encode(`async:${paths[i]}`),
    onSyncMiss: (_i, p) => misses.push(p),
    now: () => 5000,
  });
  const fs = createFs(vfs);
  return { vfs, fs, areas, persisted, misses, paths };
}

describe('PC file access', () => {
  it('sees the game folder, ignoring letter case and the PC www/ folder', () => {
    const { fs } = setup();
    expect(fs.existsSync('/game/data/Map001.json')).toBe(true);
    expect(fs.existsSync('DATA/map001.JSON')).toBe(true);
    expect(fs.existsSync('data\\Map001.json')).toBe(true);
    expect(fs.existsSync('/game/www/data/Map001.json')).toBe(true);
    expect(fs.existsSync(path.join(path.dirname('/game/index.html'), 'data'))).toBe(true);
    expect(fs.existsSync('/play/g1/data/System.json')).toBe(true);
    expect(fs.existsSync('file:///game/package.json')).toBe(true);
    expect(fs.existsSync('data/Map999.json')).toBe(false);
    expect(fs.statSync('data')!.isDirectory()).toBe(true);
    expect(fs.statSync('data/Map001.json')!.isFile()).toBe(true);
    expect(fs.statSync('data/Map001.json')!.size).toBe('data/Map001.json'.length * 10);
    expect(fs.readdirSync('/game')).toEqual(['data', 'img', 'index.html', 'locales', 'package.json', 'save']);
    const entries = fs.readdirSync('locales', { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>;
    expect(entries.map((e) => [e.name, e.isDirectory()])).toEqual([['en', true]]);
    expect(fs.readdirSync('locales', { recursive: true })).toEqual(['en', 'en/items.json']);
  });

  it('reads files sent along, then instant reads, then reports what it could not read', () => {
    const { fs, misses } = setup({
      pre: { 'package.json': '{"name":"g"}' },
      syncRead: (_i, p) => (p === 'data/System.json' ? new TextEncoder().encode('{"sys":1}') : null),
    });
    expect(JSON.parse(fs.readFileSync('package.json') as unknown as string)).toEqual({ name: 'g' });
    expect(fs.readFileSync('package.json', 'utf8')).toBe('{"name":"g"}');
    expect(fs.readFileSync('data/System.json', { encoding: 'utf8' })).toBe('{"sys":1}');
    expect(() => fs.readFileSync('data/Map001.json')).toThrow(expect.objectContaining({ code: 'EIO' }));
    expect(misses).toEqual(['data/Map001.json']);
    expect(() => fs.readFileSync('nope.txt')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => fs.readFileSync('data')).toThrow(expect.objectContaining({ code: 'EISDIR' }));
  });

  it('reads asynchronously from storage', async () => {
    const { fs } = setup();
    expect(await fs.promises.readFile('data/Map001.json', 'utf8')).toBe('async:data/Map001.json');
    const viaCallback = await new Promise((resolve, reject) => fs.readFile('locales/en/items.json', 'utf8', (e: unknown, d?: unknown) => (e ? reject(e) : resolve(d))));
    expect(viaCallback).toBe('async:locales/en/items.json');
    await expect(fs.promises.readFile('missing.json')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps MV saves where the browser version keeps them', () => {
    const { fs, areas, persisted } = setup({ areas: { ls: { 'RPG Global': 'G' } } });
    // StorageManager.saveToLocalFile (MV 1.6)
    const dir = path.join(path.dirname('/game/index.html'), 'save/');
    expect(fs.existsSync(dir)).toBe(true); // a save exists, so the folder does
    fs.writeFileSync(`${dir}file1.rpgsave`, 'DATA1');
    expect(areas.ls.get('RPG File1')?.v).toBe('DATA1');
    expect(persisted.at(-1)).toEqual(['ls', 'RPG File1', 'DATA1']);
    expect(fs.readFileSync(`${dir}file1.rpgsave`, { encoding: 'utf8' })).toBe('DATA1');
    expect(fs.readFileSync(`${dir}global.rpgsave`, { encoding: 'utf8' })).toBe('G');
    // backup
    fs.writeFileSync(`${dir}file1.rpgsave.bak`, 'OLD');
    expect(areas.ls.get('RPG File1bak')?.v).toBe('OLD');
    expect((fs.readdirSync(dir) as string[]).sort()).toEqual(['file1.rpgsave', 'file1.rpgsave.bak', 'global.rpgsave', 'locale.rpgsave']);
    fs.unlinkSync(`${dir}file1.rpgsave.bak`);
    expect(areas.ls.has('RPG File1bak')).toBe(false);
    expect(persisted.at(-1)).toEqual(['ls', 'RPG File1bak', null]);
  });

  it('ignores save files that came in the zip once the save store decides', () => {
    const paths = ['index.html', 'save/file1.rpgsave', 'save/global.rpgsave', 'save/notes.txt'];
    const { fs } = setup({ paths, areas: { ls: { 'RPG File1': 'MINE', 'RPG Global': 'G' } } });
    expect(fs.readFileSync('save/file1.rpgsave', 'utf8')).toBe('MINE');
    fs.unlinkSync('save/file1.rpgsave'); // deleted in the game's load screen
    expect(fs.existsSync('save/file1.rpgsave')).toBe(false);
    expect(fs.readdirSync('save')).toEqual(['global.rpgsave', 'notes.txt']);
  });

  it('older MV builds find the save folder from the page address', () => {
    const { fs, areas } = setup({ paths: ['index.html'] });
    const dir = decodeURIComponent('/play/g1/index.html'.replace(/(\/www|)\/[^/]*$/, '/save/'));
    expect(fs.existsSync(dir)).toBe(false);
    fs.mkdirSync(dir);
    fs.writeFileSync(`${dir}file2.rpgsave`, 'X');
    expect(areas.ls.get('RPG File2')?.v).toBe('X');
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("follows MZ's save routine (rename to a backup, write, remove the backup) in the browser save store", () => {
    const { fs, areas, persisted } = setup({ engine: 'mz', paths: ['index.html'], areas: { lf: { 'rmmzsave.123.file1': 'OLD' } } });
    const dir = path.join(path.dirname('/game/index.html'), 'save/');
    const file = `${dir}file1.rmmzsave`;
    const backup = `${file}_`;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    if (fs.existsSync(backup)) fs.unlinkSync(backup);
    if (fs.existsSync(file)) fs.renameSync(file, backup);
    expect(areas.lf.has('rmmzsave.123.file1')).toBe(false);
    expect(fs.readFileSync(backup, { encoding: 'utf8' })).toBe('OLD');
    fs.writeFileSync(file, 'NEW');
    if (fs.existsSync(backup)) fs.unlinkSync(backup);
    expect(areas.lf.get('rmmzsave.123.file1')?.v).toBe('NEW');
    expect([...areas.fs.keys()]).toEqual([]);
    // The last change for each key is what lands in the database.
    const last = new Map(persisted.map(([a, k, v]) => [`${a}:${k}`, v]));
    expect(last.get('lf:rmmzsave.123.file1')).toBe('NEW');
    expect(last.get('fs:/game/save/file1.rmmzsave_')).toBe(null);
    expect(fs.readdirSync(dir)).toEqual(['file1.rmmzsave']);
  });

  it('lets plugins write their own files, over the game files too', () => {
    const { fs, areas } = setup({ pre: { 'save/locale.rpgsave': 'en' } });
    expect(fs.readFileSync('save/locale.rpgsave', 'utf8')).toBe('en');
    fs.writeFileSync('save/locale.rpgsave', 'fr');
    expect(fs.readFileSync('save/locale.rpgsave', 'utf8')).toBe('fr');
    expect(areas.fs.get('/game/save/locale.rpgsave')?.v).toBe('fr');
    fs.appendFileSync('save/locale.rpgsave', '!');
    expect(fs.readFileSync('save/locale.rpgsave', 'utf8')).toBe('fr!');
    fs.writeFileSync('save/bytes.dat', Buffer.from([1, 2, 3]));
    expect([...(fs.readFileSync('save/bytes.dat') as Buffer)]).toEqual([1, 2, 3]);
    // Deleting one of the game's own files hides it until it is written again.
    fs.unlinkSync('data/Map001.json');
    expect(fs.existsSync('data/Map001.json')).toBe(false);
    expect(fs.readdirSync('data')).toEqual(['System.json']);
    fs.writeFileSync('data/Map001.json', '{}');
    expect(fs.readFileSync('data/Map001.json', 'utf8')).toBe('{}');
  });

  it('keeps files outside the game folder (e.g. APPDATA)', () => {
    const { fs } = setup();
    const dir = '/home/player/.config/MyGame/sub';
    expect(fs.mkdirSync(dir, { recursive: true })).toBe('/home/player/.config/MyGame');
    fs.writeFileSync(`${dir}/settings.json`, '{"v":1}');
    expect(fs.readdirSync('/home/player/.config')).toEqual(['MyGame']);
    expect(fs.readFileSync(`${dir}/settings.json`, 'utf8')).toBe('{"v":1}');
    fs.rmSync('/home/player/.config/MyGame', { recursive: true });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('gives Node-style errors', () => {
    const { fs } = setup();
    expect(() => fs.mkdirSync('data')).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expect(() => fs.mkdirSync('a/b')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => fs.rmdirSync('data')).toThrow(expect.objectContaining({ code: 'ENOTEMPTY' }));
    expect(() => fs.writeFileSync('nofolder/x.txt', 'x')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => fs.readdirSync('package.json')).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
    expect(fs.statSync('nothing', { throwIfNoEntry: false })).toBeUndefined();
    try {
      fs.readFileSync('nothing.txt');
    } catch (e) {
      expect((e as Error).message).toBe("ENOENT: no such file or directory, open '/game/nothing.txt'");
    }
  });

  it('supports file descriptors', () => {
    const { fs } = setup();
    const fd = fs.openSync('log.txt', 'w');
    fs.writeSync(fd, 'hello ');
    fs.writeSync(fd, Buffer.from('world'));
    fs.closeSync(fd);
    expect(fs.readFileSync('log.txt', 'utf8')).toBe('hello world');
    const rd = fs.openSync('log.txt', 'r');
    const buf = Buffer.alloc(5);
    expect(fs.readSync(rd, buf, 0, 5, 6)).toBe(5);
    expect(buf.toString()).toBe('world');
    fs.closeSync(rd);
  });

  it('calls callbacks a moment later', async () => {
    const { fs } = setup();
    const cb = vi.fn();
    fs.stat('data', cb);
    expect(cb).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 5));
    expect(cb).toHaveBeenCalledWith(null, expect.objectContaining({ size: 0 }));
    const exists = await new Promise((r) => fs.exists('package.json', r));
    expect(exists).toBe(true);
  });
});
