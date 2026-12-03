// RPG Maker 2000/2003 (EasyRPG): file index, player page route, import helpers and the save folder.
import { describe, expect, it } from 'vitest';
import { makeFilterContext, pcSaveKind, shouldSkip } from '../src/import/filter';
import { bytesToBase64 } from '../src/shared/encode';
import type { GameManifest, GameRecord } from '../src/shared/types';
import {
  decodeGameText,
  encodingLabel,
  isMarkerDll,
  pickTitle,
  saveFileForKey,
  saveFileName,
  saveKey,
  TEXT_ENCODINGS,
  titleFromIni,
} from '../src/runtime/easyrpg/game-info';
import { buildIndexJson, indexKey } from '../src/runtime/easyrpg/index-json';
import { easyRpgRoute, pageConfig } from '../src/runtime/easyrpg/route';
import { createSaveFs, diffSaveFiles, saveFilesFromBoot, type EmFs, type SaveDiff } from '../src/runtime/easyrpg/save-fs';

const ascii = (s: string) => new TextEncoder().encode(s);
const bytes = (...parts: Array<string | number[]>) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...ascii(p)] : p)));

describe('index.json', () => {
  const parse = (paths: string[]) => JSON.parse(buildIndexJson(paths, new Date('2026-12-02T10:00:00Z')));

  it('follows gencache 2: top-level files keep extensions, files in folders lose them', () => {
    const j = parse(['RPG_RT.ldb', 'RPG_RT.lmt', 'RPG_RT.ini', 'Map0001.lmu', 'CharSet/Hero.png', 'Music/Town 1.mid', 'Language/de/Meta.ini']);
    expect(j.metadata).toEqual({ version: 2, date: '2026-12-02' });
    expect(j.cache['rpg_rt.ldb']).toBe('RPG_RT.ldb');
    expect(j.cache['rpg_rt.ini']).toBe('RPG_RT.ini');
    expect(j.cache['map0001.lmu']).toBe('Map0001.lmu');
    expect(j.cache.charset).toEqual({ _dirname: 'CharSet', hero: 'Hero.png' });
    expect(j.cache.music).toEqual({ _dirname: 'Music', 'town 1': 'Town 1.mid' });
    // .ini and .po keep their extension even inside folders.
    expect(j.cache.language.de).toEqual({ _dirname: 'de', 'meta.ini': 'Meta.ini' });
  });

  it('special-cases ExFont and prefers the format the player looks for first', () => {
    const j = parse(['ExFont.png', 'Picture/a.png', 'Picture/A.bmp', 'Sound/x.wav', 'Sound/x.ogg']);
    expect(j.cache.exfont).toBe('ExFont.png');
    expect(j.cache.picture.a).toBe('A.bmp');
    expect(j.cache.sound.x).toBe('x.ogg');
  });

  it('lower-cases and NFKC-normalizes keys but keeps real names', () => {
    expect(indexKey('ＣｈａｒＳｅｔ')).toBe('charset');
    const j = parse(['Ｐｉｃｔｕｒｅ/ＢＧ.png']);
    expect(j.cache.picture).toEqual({ _dirname: 'Ｐｉｃｔｕｒｅ', bg: 'ＢＧ.png' });
  });

  it('ignores names that would clash with "_dirname"', () => {
    const j = parse(['_dirname/x.png', 'a/_dirname', 'a/b.png']);
    expect(j.cache._dirname).toBeUndefined();
    expect(j.cache.a).toEqual({ _dirname: 'a', b: 'b.png' });
  });
});

const record = (extra: Partial<GameRecord> = {}): GameRecord => ({
  id: 'g1',
  title: 'Test <Game>',
  engine: 'rm2k',
  addedAt: 0,
  sizeBytes: 0,
  fileCount: 0,
  entry: '',
  ...extra,
});
const manifest: GameManifest = { id: 'g1', paths: ['RPG_RT.ldb', 'CharSet/Hero.png'], sizes: [1, 1] };

describe('player page route', () => {
  it('makes the page, with the start-up data, our script and EasyRPG', async () => {
    const res = easyRpgRoute('', record(), manifest, '/play/g1/__rpgp__/boot.js');
    expect(res).toBeInstanceOf(Response);
    const html = await (res as Response).text();
    expect(html).toContain('<script src="/play/g1/__rpgp__/boot.js"></script>');
    expect(html).toContain('<script src="/runtime/easyrpg.js"></script>');
    expect(html).toContain('<script src="/runtime/easyrpg-player/index.js"></script>');
    expect(html).toContain('<canvas id="canvas"');
    expect(html).toContain('<title>Test &#60;Game&#62;</title>');
    // The shim comes before EasyRPG, which comes after the canvas.
    expect(html.indexOf('/runtime/easyrpg.js')).toBeLessThan(html.indexOf('/runtime/easyrpg-player/index.js'));
    expect(html.indexOf('id="canvas"')).toBeLessThan(html.indexOf('/runtime/easyrpg-player/index.js'));
  });

  it('answers index.json from the file list', async () => {
    const res = easyRpgRoute('games/default/index.json', record(), manifest, '/b.js');
    const j = JSON.parse(await (res as Response).text());
    expect(j.cache.charset.hero).toBe('Hero.png');
  });

  it('passes game files through as paths', () => {
    expect(easyRpgRoute('games/default/CharSet/Hero.png', record(), manifest, '/b.js')).toBe('CharSet/Hero.png');
    expect(easyRpgRoute('Games/Default/RPG_RT.ldb', record(), manifest, '/b.js')).toBe('RPG_RT.ldb');
    expect(easyRpgRoute('RPG_RT.ldb', record(), manifest, '/b.js')).toBe('RPG_RT.ldb');
  });

  it('turns game options into command-line options', () => {
    expect(pageConfig(record())).toEqual({ args: [] });
    expect(pageConfig(record({ easyrpg: { encoding: '932' } }))).toEqual({ args: ['--encoding', '932'] });
  });
});

describe('import helpers', () => {
  it('recognizes PC saves and marker DLLs', () => {
    expect(saveFileName('Save01.lsd')).toBe('Save01.lsd');
    expect(saveFileName('SAVE15.LSD')).toBe('Save15.lsd');
    expect(saveFileName('Save/Save01.lsd')).toBeNull();
    expect(saveFileName('Save01.lsd.bak')).toBeNull();
    expect(saveKey('Save01.lsd')).toBe('/game/Save01.lsd');
    expect(saveFileForKey('/game/Save01.lsd')).toBe('Save01.lsd');
    expect(saveFileForKey('/game/save/file1.rpgsave')).toBeNull();
    expect(isMarkerDll('Harmony.dll')).toBe(true);
    expect(isMarkerDll('sub/harmony.dll')).toBe(false);
  });

  it('keeps marker DLLs and finds 2000/2003 PC saves when importing', () => {
    const ctx = makeFilterContext([]);
    expect(shouldSkip('harmony.dll', ctx)).toBe(false);
    expect(shouldSkip('ultimate_rt_eb.dll', ctx)).toBe(false);
    expect(shouldSkip('RPG_RT.exe', ctx)).toBe(true);
    expect(shouldSkip('other.dll', ctx)).toBe(true);
    expect(pcSaveKind('Save03.lsd')).toBe('rm2k');
    expect(pcSaveKind('save/file1.rpgsave')).toBe('mv');
    expect(pcSaveKind('Picture/Save01.lsd')).toBeNull();
  });

  it('reads the title from RPG_RT.ini in its old Windows encoding', () => {
    // テストゲーム in Shift-JIS
    const sjis = bytes('[RPG_RT]\r\nGameTitle=', [0x83, 0x65, 0x83, 0x58, 0x83, 0x67, 0x83, 0x51, 0x81, 0x5b, 0x83, 0x80], '\r\nFullPackageFlag=1\r\n');
    expect(titleFromIni(sjis)).toBe('テストゲーム');
    // Pokémon in Windows-1252: not valid UTF-8, and as Shift-JIS it has no kana.
    const latin = bytes('[RPG_RT]\nGameTitle=Pok', [0xe9], 'mon Quest\n');
    expect(titleFromIni(latin)).toBe('Pokémon Quest');
    expect(titleFromIni(ascii('[Other]\nGameTitle=No\n[RPG_RT]\nGameTitle= Yes \n'))).toBe('Yes');
    expect(titleFromIni(ascii('[RPG_RT]\nFullPackageFlag=1\n'))).toBeUndefined();
    expect(decodeGameText(ascii('﻿plain'))).toBe('plain');
  });

  it('falls back to the folder name, then the zip name', () => {
    expect(pickTitle(undefined, 'My Game/', 'download.zip')).toBe('My Game');
    expect(pickTitle(undefined, '', 'Cool Game v1.2.zip')).toBe('Cool Game v1.2');
    expect(pickTitle(ascii('[RPG_RT]\nGameTitle=Real\n'), 'folder/', 'x.zip')).toBe('Real');
  });

  it('names text encodings, with Automatic when none is set', () => {
    expect(encodingLabel(undefined)).toBe('Automatic');
    expect(encodingLabel('932')).toBe('Japanese');
    expect(encodingLabel('874')).toBe('Code page 874');
    // Every choice is a plain code page number, as EasyRPG's --encoding wants.
    for (const e of TEXT_ENCODINGS) expect(e.code).toMatch(/^\d+$/);
  });
});

/** A small stand-in for Emscripten's FS, enough for the save folder. */
function fakeFs() {
  const DIR = 0o040000;
  const FILE = 0o100000;
  const dirs = new Set<string>(['/', '/easyrpg', '/easyrpg/Save']);
  const files = new Map<string, Uint8Array>();
  const parent = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
  const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
  const fs: EmFs = {
    readdir(p) {
      const names = new Set(['.', '..']);
      for (const d of dirs) if (d !== p && parent(d) === p) names.add(base(d));
      for (const f of files.keys()) if (parent(f) === p) names.add(base(f));
      return [...names];
    },
    stat(p) {
      if (dirs.has(p)) return { mode: DIR };
      if (files.has(p)) return { mode: FILE };
      throw new Error(`ENOENT ${p}`);
    },
    isDir: (m) => (m & 0o170000) === DIR,
    isFile: (m) => (m & 0o170000) === FILE,
    readFile(p) {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT ${p}`);
      return f.slice();
    },
    writeFile(p, d) {
      files.set(p, d.slice());
    },
    mkdir(p) {
      dirs.add(p);
    },
    analyzePath: (p) => ({ exists: dirs.has(p) || files.has(p) }),
    filesystems: { MEMFS: { mount: () => ({ root: true }) } },
  };
  return { fs, files, dirs };
}

describe('save folder', () => {
  const mount = { mountpoint: '/easyrpg/Save' };
  const save1 = new Uint8Array([0x0b, 0x4c, 0x63, 0x66, 1, 2, 3]);

  it('picks the save files out of the start-up data', () => {
    const files = saveFilesFromBoot([
      ['fs', '/game/Save01.lsd', { $rpgpBin: bytesToBase64(save1) }, 1],
      ['fs', '/game/Sub/x.txt', 'text', 1],
      ['ls', 'RPG File1', 'mv save', 1],
      ['fs', '/game/../outside', 'x', 1],
      ['fs', '/other/Save02.lsd', 'x', 1],
    ]);
    expect([...files.keys()]).toEqual(['Save01.lsd', 'Sub/x.txt']);
    expect(files.get('Save01.lsd')).toEqual(save1);
    expect(files.get('Sub/x.txt')).toEqual(ascii('text'));
  });

  it('fills the folder at start and stores only what changed on each sync', async () => {
    const { fs, files: disk } = fakeFs();
    const stored: SaveDiff[] = [];
    const saveFs = createSaveFs({
      getFs: () => fs,
      files: new Map([['Save01.lsd', save1], ['Sub/x.txt', ascii('a')]]),
      store: async (d) => {
        stored.push(d);
      },
    });
    const sync = (populate: boolean) =>
      new Promise<unknown>((resolve) => saveFs.type.syncfs(mount, populate, resolve));

    expect(saveFs.type.mount(mount)).toEqual({ root: true });
    expect(await sync(true)).toBeNull();
    expect(disk.get('/easyrpg/Save/Save01.lsd')).toEqual(save1);
    expect(disk.get('/easyrpg/Save/Sub/x.txt')).toEqual(ascii('a'));

    expect(await sync(false)).toBeNull();
    expect(stored).toEqual([]);

    fs.writeFile('/easyrpg/Save/Save02.lsd', new Uint8Array([9]));
    fs.writeFile('/easyrpg/Save/Save01.lsd', new Uint8Array([7, 7]));
    expect(await sync(false)).toBeNull();
    expect(stored).toHaveLength(1);
    expect(stored[0].changed).toEqual([
      ['Save01.lsd', new Uint8Array([7, 7])],
      ['Save02.lsd', new Uint8Array([9])],
    ]);
    expect(stored[0].removed).toEqual([]);

    disk.delete('/easyrpg/Save/Sub/x.txt');
    await saveFs.flush();
    expect(stored).toHaveLength(2);
    expect(stored[1]).toEqual({ changed: [], removed: ['Sub/x.txt'] });
  });

  it('reports a failed write and tries again on the next sync', async () => {
    const { fs } = fakeFs();
    let fail = true;
    const stored: SaveDiff[] = [];
    const saveFs = createSaveFs({
      getFs: () => fs,
      files: new Map(),
      store: async (d) => {
        if (fail) throw new Error('disk full');
        stored.push(d);
      },
    });
    const sync = (populate: boolean) =>
      new Promise<unknown>((resolve) => saveFs.type.syncfs(mount, populate, resolve));
    await sync(true);
    fs.writeFile('/easyrpg/Save/Save01.lsd', save1);
    expect(String(await sync(false))).toContain('disk full');
    fail = false;
    expect(await sync(false)).toBeNull();
    expect(stored[0].changed.map(([name]) => name)).toEqual(['Save01.lsd']);
  });

  it('compares files by content', () => {
    const a = new Map([['x', new Uint8Array([1])]]);
    expect(diffSaveFiles(a, new Map([['x', new Uint8Array([1])]]))).toEqual({ changed: [], removed: [] });
    expect(diffSaveFiles(a, new Map([['x', new Uint8Array([2])]])).changed).toHaveLength(1);
  });
});
