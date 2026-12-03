/**
 * 7-Zip (WebAssembly) archive reading: listing, and unpacking into one
 * temporary "pack" file the way the import worker does.
 *
 * The RAR fixtures are a tiny made-up MV game (tests/fixtures), packed with
 * WinRAR as RAR5 (solid) and RAR4. 7z archives are made by 7-Zip itself here.
 *
 * Optional check against a real archive on this computer:
 *   $env:RPGP_REAL_ARCHIVE = 'E:\path\to\game.rar'; npx vitest run tests/sevenzip.test.ts
 */
import { describe, expect, it } from 'vitest';
import {
  extractArchive,
  listArchive,
  parseListing,
  SevenZipError,
  type ArchiveInput,
  type ExtractTarget,
  type PackFile,
  type SevenZipLoader,
} from '../src/import/sevenzip';

// Node APIs are reached indirectly so the browser-oriented type settings still apply.
const nodeFs = 'node:fs';
type NodeFs = { readFileSync(path: URL | string): Uint8Array; openAsBlob(path: string): Promise<Blob> };
const fs = (await import(/* @vite-ignore */ nodeFs)) as NodeFs;
const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

type Factory = (opts: Record<string, unknown>) => Promise<unknown>;
const wasm = WebAssembly.compile(fs.readFileSync(new URL('../node_modules/7z-wasm/7zz.wasm', import.meta.url)) as Uint8Array<ArrayBuffer>);
const loader: SevenZipLoader = {
  wasm: () => wasm,
  factory: async () => (await import('7z-wasm')).default as unknown as Factory,
};

const fixture = (name: string): ArchiveInput => ({
  kind: 'bytes',
  data: fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url)),
  name,
});

/** A pack file in memory. */
class MemoryPack implements PackFile {
  bytes = new Uint8Array(0);
  write(data: Uint8Array, at: number): number {
    if (at + data.length > this.bytes.length) {
      const bigger = new Uint8Array(Math.max(at + data.length, this.bytes.length * 2));
      bigger.set(this.bytes);
      this.bytes = bigger;
    }
    this.bytes.set(data, at);
    return data.length;
  }
  read(into: Uint8Array, at: number): number {
    const n = Math.max(0, Math.min(into.length, this.bytes.length - at));
    into.set(this.bytes.subarray(at, at + n));
    return n;
  }
  slice(start: number, size: number): string {
    return new TextDecoder().decode(this.bytes.subarray(start, start + size));
  }
}

/** Runs 7-Zip with files in memory, e.g. to make a test archive. */
async function sevenZipMake(files: Record<string, string>, args: string[], out: string): Promise<Uint8Array> {
  const factory = await loader.factory();
  const compiled = await loader.wasm();
  const mod = (await factory({
    print: () => {},
    printErr: () => {},
    stdin: () => null,
    instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
      void WebAssembly.instantiate(compiled, imports).then((i) => done(i, compiled));
      return {};
    },
  })) as { FS: { mkdirTree(p: string): void; writeFile(p: string, d: string): void; readFile(p: string): Uint8Array; chdir(p: string): void }; callMain(a: string[]): number };
  for (const [path, text] of Object.entries(files)) {
    mod.FS.mkdirTree(`/src/${path.split('/').slice(0, -1).join('/')}`);
    mod.FS.writeFile(`/src/${path}`, text);
  }
  mod.FS.chdir('/src');
  const code = mod.callMain(['a', ...args, '-y', '-bd', out, '*']);
  expect(code).toBe(0);
  return mod.FS.readFile(out);
}

const keyOf = (p: string) => p.toLowerCase();

describe('parseListing', () => {
  it('reads items, folders and archive properties', () => {
    const lines = [
      '7-Zip (z) 24.09 (LE)',
      '',
      'Listing archive: /in/game.rar',
      '',
      '--',
      'Path = /in/game.rar',
      'Type = Rar5',
      'Comment = Downloaded from somewhere',
      '----------',
      'Solid = -',
      'Multivolume = -',
      '',
      '----------',
      'Path = Game/www/img/a = b.png',
      'Folder = -',
      'Size = 1234',
      'Attributes = A',
      'Encrypted = -',
      '',
      'Path = Game/www/img',
      'Folder = +',
      'Size = 0',
      'Attributes = D',
      '',
      'Path = Game/www/data:Zone.Identifier',
      'Size = 26',
      'Alternate Stream = +',
      '',
      'Path = Game/7z-dir',
      'Size = 0',
      'Attributes = D drwxr-xr-x',
      '',
      'Path = Game/secret.txt',
      'Size = 5',
      'Attributes = A -rw-r--r--',
      'Encrypted = +',
      'Split After = -',
    ];
    const l = parseListing(lines);
    expect(l.type).toBe('Rar5');
    expect(l.multiVolume).toBe(false);
    expect(l.items).toEqual([
      { path: 'Game/www/img/a = b.png', size: 1234, isDir: false, encrypted: false },
      { path: 'Game/www/img', size: 0, isDir: true, encrypted: false },
      { path: 'Game/7z-dir', size: 0, isDir: true, encrypted: false },
      { path: 'Game/secret.txt', size: 5, isDir: false, encrypted: true },
    ]);
  });

  it('notices a part of a split archive', () => {
    const l = parseListing(['--', 'Type = Rar5', 'Multivolume = +', 'Volumes = 1', '', '----------', 'Path = a.png', 'Size = 1', 'Split After = +', '']);
    expect(l.multiVolume).toBe(true);
  });
});

describe.each(['mini-game-rar5.rar', 'mini-game-rar4.rar'])('%s', (name) => {
  it('lists the files with their Unicode names', async () => {
    const l = await listArchive(loader, fixture(name));
    expect(l.type).toMatch(/^Rar/);
    const files = l.items.filter((i) => !i.isDir).map((i) => i.path).sort();
    expect(files).toEqual(
      [
        'Mini Game/Game.exe',
        'Mini Game/locales/en-US.pak',
        'Mini Game/nw.dll',
        'Mini Game/package.json',
        'Mini Game/www/data/System.json',
        'Mini Game/www/img/pictures/タイトル.png',
        'Mini Game/www/index.html',
        'Mini Game/www/js/rpg_core.js',
        'Mini Game/www/save/file1.rpgsave',
      ].sort(),
    );
    expect(l.items.find((i) => i.path === 'Mini Game/www/index.html')?.size).toBe(78);
  });

  it('unpacks only the wanted files into the pack', async () => {
    const pack = new MemoryPack();
    const targets = new Map<string, ExtractTarget>([
      [keyOf('Mini Game/www/index.html'), {}],
      [keyOf('Mini Game/www/data/System.json'), { collect: true }],
      [keyOf('Mini Game/www/img/pictures/タイトル.png'), {}],
      [keyOf('Mini Game/www/save/file1.rpgsave'), { memoryOnly: true }],
    ]);
    let bytes = 0;
    const out = await extractArchive(loader, fixture(name), { targets, keyOf, pack, onBytes: (n) => (bytes += n) });
    expect(out.exitCode).toBe(0);
    expect(out.damaged).toEqual([]);
    expect([...out.files.keys()].sort()).toEqual([...targets.keys()].sort());

    const html = out.files.get(keyOf('Mini Game/www/index.html'))!;
    expect(pack.slice(html.start, html.size)).toContain('<title>Mini Game</title>');
    const pic = out.files.get(keyOf('Mini Game/www/img/pictures/タイトル.png'))!;
    expect(pack.slice(pic.start, pic.size)).toBe('not really a png, but the bytes are what count');

    const system = out.files.get(keyOf('Mini Game/www/data/System.json'))!;
    expect(new TextDecoder().decode(system.data)).toContain('"gameTitle":"Mini Game"');
    expect(pack.slice(system.start, system.size)).toContain('"gameTitle":"Mini Game"');

    const save = out.files.get(keyOf('Mini Game/www/save/file1.rpgsave'))!;
    expect(save.start).toBe(-1);
    expect(new TextDecoder().decode(save.data)).toBe('N4IgLgFgpgtgziAXAbVAZwJYC8CMQ');

    // Dropped files (the .exe, nw.dll, rpg_core.js…) take no room in the pack.
    expect(out.packEnd).toBe(html.size + system.size + pic.size);
    // …but count towards progress, as 7-Zip still unpacks them.
    expect(bytes).toBeGreaterThan(out.packEnd);
  });
});

describe('7z archives', () => {
  const game = {
    'Quest/www/index.html': '<title>Quest</title>',
    'Quest/www/js/rmmz_core.js': 'Utils.RPGMAKER_VERSION = "1.8.0";',
    'Quest/www/data/System.json': '{"gameTitle":"Quest"}',
  };

  it('unpacks a solid LZMA2 archive', async () => {
    const data = await sevenZipMake(game, ['-t7z', '-mx=9'], '/game.7z');
    const input: ArchiveInput = { kind: 'bytes', data, name: 'game.7z' };
    const l = await listArchive(loader, input);
    expect(l.type).toBe('7z');
    expect(l.items.filter((i) => !i.isDir).length).toBe(3);
    const pack = new MemoryPack();
    const targets = new Map<string, ExtractTarget>(Object.keys(game).map((p) => [keyOf(p), {}]));
    const out = await extractArchive(loader, input, { targets, keyOf, pack });
    for (const [path, text] of Object.entries(game)) {
      const f = out.files.get(keyOf(path))!;
      expect(pack.slice(f.start, f.size)).toBe(text);
    }
  });

  it('reports a password-protected archive', async () => {
    const hidden = await sevenZipMake(game, ['-t7z', '-psecret', '-mhe=on'], '/hidden.7z');
    const err = await listArchive(loader, { kind: 'bytes', data: hidden, name: 'hidden.7z' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SevenZipError);
    expect((err as SevenZipError).code).toBe('encrypted');

    // Names visible, contents locked: the listing marks the files.
    const locked = await sevenZipMake(game, ['-t7z', '-psecret'], '/locked.7z');
    const l = await listArchive(loader, { kind: 'bytes', data: locked, name: 'locked.7z' });
    expect(l.items.filter((i) => !i.isDir).every((i) => i.encrypted)).toBe(true);
  });

  it('reports a file that is not an archive', async () => {
    const err = await listArchive(loader, { kind: 'bytes', data: new TextEncoder().encode('just some text'), name: 'notes.rar' }).catch((e: unknown) => e);
    expect((err as SevenZipError).code).toBe('not-archive');
  });

  it('reports an archive that was cut short', async () => {
    const data = await sevenZipMake(game, ['-t7z'], '/game.7z');
    const err = await listArchive(loader, { kind: 'bytes', data: data.subarray(0, data.length - 40), name: 'game.7z' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SevenZipError);
    expect(['damaged', 'not-archive']).toContain((err as SevenZipError).code);
  });
});

const realArchive = env.RPGP_REAL_ARCHIVE;
describe.skipIf(!realArchive)('a real game archive', () => {
  it('unpacks every file at its listed size', async () => {
    const data = fs.readFileSync(realArchive!);
    const input: ArchiveInput = { kind: 'bytes', data, name: realArchive!.split(/[\\/]/).pop()! };
    const l = await listArchive(loader, input);
    const files = l.items.filter((i) => !i.isDir);
    const targets = new Map<string, ExtractTarget>(files.map((f) => [keyOf(f.path), {}]));
    let end = 0;
    const pack: PackFile = {
      write: (d, at) => ((end = Math.max(end, at + d.length)), d.length),
      read: (into) => into.length,
    };
    const started = performance.now();
    const out = await extractArchive(loader, input, { targets, keyOf, pack });
    const ms = performance.now() - started;
    expect(out.damaged).toEqual([]);
    for (const f of files) expect(out.files.get(keyOf(f.path))?.size, f.path).toBe(f.size);
    console.log(`${l.type}: ${files.length} files, ${end} bytes in ${Math.round(ms)} ms`);
  }, 600_000);
});
