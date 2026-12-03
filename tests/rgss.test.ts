// RPG Maker XP/VX/VX Ace (mkxp-z): Game.ini, save folder names, the archive and
// memory plans, stored zips and keeping the save folder in step with the app.
// The PC server's part is in rgss-server.test.mjs.
import { unzipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { crc32 } from '../src/import/crc32';
import { pcSaveKind } from '../src/import/filter';
import {
  canonicalRtpName,
  isSafeRtpName,
  parseGameIni,
  pickTitle,
  readGameIni,
  RGSS_SAVE_EXTENSIONS,
  rgssFileForKey,
  rgssSaveFileName,
  rtpLabel,
  SAVE_KEY_PREFIX,
  saveFolderName,
} from '../src/runtime/rgss/game-ini';
import { MEMORY_LIMITS, pcSaveFiles, planGameArchive, planMemory } from '../src/runtime/rgss/plan';
import { punycodeEncode } from '../src/runtime/rgss/punycode';
import { bytesOf, SaveSync, saveFolderPath } from '../src/runtime/rgss/save-sync';
import type { EmscriptenFS } from '../src/runtime/rgss/vendor/nostalgist';
import { centralDirectory, localHeader, localHeaderSize, type ZipEntry } from '../src/runtime/rgss/zip-store';
import { applySaveChanges, getSaves, type SaveChange, type SaveRow } from '../src/shared/db';
import { detectEngine } from '../src/shared/engines';
import { isRgss } from '../src/shared/types';

vi.mock('../src/shared/db', () => ({
  getSaves: vi.fn(async () => []),
  applySaveChanges: vi.fn(async () => {}),
}));

const ascii = (s: string) => new TextEncoder().encode(s);
const MB = 1024 * 1024;

describe('punycode (save folder names)', () => {
  it('matches RFC 3492 and mkxp-z', () => {
    expect(punycodeEncode('他们为什么不说中文')).toBe('ihqwcrb4cv8a8dqg056pqjye');
    expect(punycodeEncode('3年B組金八先生')).toBe('3B-ww4c5e180e575a65lsy2b');
    expect(punycodeEncode('安室奈美恵-with-SUPER-MONKEYS')).toBe('-with-SUPER-MONKEYS-pc58ag80a8qai00g7n9n');
    expect(punycodeEncode('PorquénopuedensimplementehablarenEspañol')).toBe('PorqunopuedensimplementehablarenEspaol-fmd56a');
    expect(punycodeEncode('テスト')).toBe('zckzah');
  });

  it('adds a "-" after plain titles, like mkxp-z', () => {
    expect(punycodeEncode('Crysalis')).toBe('Crysalis-');
    expect(saveFolderName('Crysalis')).toBe('Crysalis-');
  });

  it('swaps characters folders cannot hold before encoding', () => {
    expect(saveFolderName('A/B\\C*D?E|F"G:H<I>J')).toBe("A_B_C_D_E_F'G;H(I)J-");
    expect(saveFolderName('Tab\there')).toBe('Tab_here-');
  });
});

describe('Game.ini', () => {
  it('reads the title, engine library, scripts and RTPs from [Game]', () => {
    const ini = parseGameIni(
      '; made by RPG Maker VX Ace\r\n[Game]\r\nRTP=RPGVXAce\r\nLibrary=System\\RGSS301.dll\r\nScripts=Data\\Scripts.rvdata2\r\nTitle= Crysalis \r\n\r\n[Other]\r\nTitle=Not this\r\n',
    );
    expect(ini).toEqual({ title: 'Crysalis', rtps: ['RPGVXAce'], library: 'System\\RGSS301.dll', scripts: 'Data\\Scripts.rvdata2' });
  });

  it('lists XP RTPs in order, once each, skipping empty ones', () => {
    const ini = parseGameIni('[game]\nLibrary=RGSS104E.dll\ntitle=KNight-Blade\nRTP1=Standard\nRTP2=\nRTP3=standard\n');
    expect(ini.title).toBe('KNight-Blade');
    expect(ini.rtps).toEqual(['Standard']);
    expect(parseGameIni('[Game]\nRTP1=Standard\nRTP2=Extra\n').rtps).toEqual(['Standard', 'Extra']);
  });

  it('keeps the first value and copes with a missing section', () => {
    expect(parseGameIni('[Game]\nTitle=One\nTitle=Two\n').title).toBe('One');
    expect(parseGameIni('Title=Outside\n')).toEqual({ title: undefined, rtps: [], library: undefined, scripts: undefined });
  });

  it('reads Japanese (Shift-JIS) titles and UTF-8 with a byte order mark', () => {
    const sjis = new Uint8Array([...ascii('[Game]\r\nTitle='), 0x83, 0x65, 0x83, 0x58, 0x83, 0x67, ...ascii('\r\n')]);
    expect(readGameIni(sjis).title).toBe('テスト');
    expect(readGameIni(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('[Game]\nTitle=Café\n')])).title).toBe('Café');
  });

  it('picks a title: Game.ini, then the game folder, then the archive name', () => {
    expect(pickTitle(ascii('[Game]\nTitle=Crysalis\n'), 'x/', 'y.zip')).toBe('Crysalis');
    expect(pickTitle(ascii('[Game]\nTitle=\n'), 'Games/Knight Blade/', 'kb.zip')).toBe('Knight Blade');
    expect(pickTitle(undefined, '', 'My Game.7z')).toBe('My Game');
    expect(pickTitle(undefined, '', 'Other.RAR')).toBe('Other');
    expect(pickTitle(undefined, '', '.zip')).toBe('Game');
  });
});

describe('RTP names', () => {
  it('spells the standard RTPs one way', () => {
    expect(canonicalRtpName('rpgvxace')).toBe('RPGVXAce');
    expect(canonicalRtpName('STANDARD')).toBe('Standard');
    expect(canonicalRtpName('RPGVX')).toBe('RPGVX');
    expect(canonicalRtpName('MyRTP')).toBe('MyRTP');
  });

  it('has friendly names', () => {
    expect(rtpLabel('Standard')).toBe('RPG Maker XP RTP');
    expect(rtpLabel('rpgvx')).toBe('RPG Maker VX RTP');
    expect(rtpLabel('RPGVXAce')).toBe('RPG Maker VX Ace RTP');
    expect(rtpLabel('MyRTP')).toBe('the "MyRTP" RTP');
  });

  it('only asks the PC for plain names', () => {
    expect(isSafeRtpName('RPGVXAce')).toBe(true);
    expect(isSafeRtpName('My RTP 2.0')).toBe(true);
    expect(isSafeRtpName('../secret')).toBe(false);
    expect(isSafeRtpName('a..b')).toBe(false);
    expect(isSafeRtpName('a/b')).toBe(false);
    expect(isSafeRtpName('')).toBe(false);
    expect(isSafeRtpName('x'.repeat(65))).toBe(false);
  });
});

describe('save files', () => {
  it('recognizes the PC version saves at the top of the game folder', () => {
    expect(rgssSaveFileName('save1.RXDATA')).toBe('Save1.rxdata');
    expect(rgssSaveFileName('Save1.rvdata')).toBe('Save1.rvdata');
    expect(rgssSaveFileName('Save01.rvdata2')).toBe('Save01.rvdata2');
    expect(rgssSaveFileName('Save.rxdata')).toBeNull();
    expect(rgssSaveFileName('Save1234.rxdata')).toBeNull();
    expect(rgssSaveFileName('Data/Save1.rxdata')).toBeNull();
    expect(rgssSaveFileName('Scripts.rxdata')).toBeNull();
    expect(pcSaveKind('Save3.rvdata2')).toBe('rgss');
    expect(pcSaveKind('Graphics/Save3.rvdata2')).toBeNull();
  });

  it('keeps saves under "/game/" + their path in the save folder', () => {
    expect(SAVE_KEY_PREFIX).toBe('/game/');
    expect(rgssFileForKey('/game/Save1.rxdata')).toBe('Save1.rxdata');
    expect(rgssFileForKey('/game/Save01.rvdata2')).toBe('Save01.rvdata2');
    expect(rgssFileForKey('/game/Other.dat')).toBeNull();
    expect(rgssFileForKey('/game/sub/Save1.rxdata')).toBeNull();
    expect(rgssFileForKey('RPG File1')).toBeNull();
    expect(saveFolderPath('/game/Save1.rxdata')).toBe('Save1.rxdata');
    expect(saveFolderPath('/game/sub/Save1.rxdata')).toBe('sub/Save1.rxdata');
    expect(saveFolderPath('/game/../evil')).toBeNull();
    expect(saveFolderPath('/game/a//b')).toBeNull();
    expect(saveFolderPath('/game/')).toBeNull();
    expect(saveFolderPath('RPG File1')).toBeNull();
    expect(RGSS_SAVE_EXTENSIONS).toEqual({ xp: '.rxdata', vx: '.rvdata', vxace: '.rvdata2' });
  });

  it('reads stored values as bytes', () => {
    const u = new Uint8Array([1, 2, 3]);
    expect(bytesOf(u)).toBe(u);
    expect([...bytesOf(u.buffer)!]).toEqual([1, 2, 3]);
    expect([...bytesOf(new DataView(u.buffer, 1, 2))!]).toEqual([2, 3]);
    expect(bytesOf('text')).toBeNull();
    expect(bytesOf({ v: 1 })).toBeNull();
  });
});

describe('finding XP/VX/VX Ace games', () => {
  it('knows the engines', () => {
    expect(detectEngine(['Game.exe', 'Game.ini', 'Game.rgssad']).engine).toBe('xp');
    expect(detectEngine(['G/Data/Scripts.rvdata', 'G/Game.ini']).engine).toBe('vx');
    expect(detectEngine(['Game.rgss3a', 'Data/Scripts.rvdata2'])).toEqual({ engine: 'vxace', root: '' });
    expect(isRgss('vxace') && isRgss('xp') && isRgss('vx')).toBe(true);
    expect(isRgss('rm2k')).toBe(false);
  });

  it('finds games whose program was renamed', () => {
    expect(detectEngine(['Hero/Hero.exe', 'Hero/Hero.ini', 'Hero/Hero.rgss3a', 'Hero/Audio/BGM/a.ogg'])).toEqual({ engine: 'vxace', root: 'Hero/' });
    expect(detectEngine(['Story.exe', 'Story.rgss2a']).engine).toBe('vx');
  });
});

describe('the game archive', () => {
  const names = (files: ReturnType<typeof planGameArchive>) => files.map((f) => f.name);

  it('leaves out programs and PC saves, keeps everything else, and fixes the names mkxp-z opens', () => {
    const paths = ['Game.exe', 'GAME.INI', 'Game.rgss3a', 'System/RGSS301.dll', 'Save1.rvdata2', 'Audio/BGM/Theme.ogg', 'Graphics/Save1.rvdata2', 'audio/bgm/theme.ogg'];
    const plan = planGameArchive(paths, [1, 2, 3, 4, 5, 6, 7, 8]);
    expect(plan).toEqual([
      { index: 1, name: 'Game.ini', size: 2 },
      { index: 2, name: 'Game.rgss3a', size: 3 },
      { index: 5, name: 'Audio/BGM/Theme.ogg', size: 6 },
      { index: 6, name: 'Graphics/Save1.rvdata2', size: 7 },
    ]);
  });

  it('renames the files of a renamed program', () => {
    expect(names(planGameArchive(['Hero.exe', 'Hero.ini', 'Hero.rgss3a', 'Config.ini'], [1, 1, 1, 1]))).toEqual(['Game.ini', 'Game.rgss3a', 'Config.ini']);
    expect(names(planGameArchive(['Story.ini', 'Data/Scripts.rxdata'], [1, 1]))).toEqual(['Game.ini', 'Data/Scripts.rxdata']);
    // Two settings files and no program to tell them apart: leave both.
    expect(names(planGameArchive(['A.ini', 'B.ini', 'Data/Scripts.rxdata'], [1, 1, 1]))).toEqual(['A.ini', 'B.ini', 'Data/Scripts.rxdata']);
  });

  it('lists the PC saves to bring along', () => {
    expect(pcSaveFiles(['Save1.rxdata', 'Data/Save2.rxdata', 'save03.RVDATA2', 'Game.ini'])).toEqual([
      [0, 'Save1.rxdata'],
      [2, 'Save03.rvdata2'],
    ]);
  });
});

describe('what goes into memory', () => {
  it('puts both into memory for a game like KNight-Blade (XP, 22 MB game and 20 MB RTP)', () => {
    expect(planMemory(22_882_414, 21_459_493)).toEqual({ game: true, rtps: true });
  });

  it('reads a big RTP from storage but keeps the game in memory (Crysalis, VX Ace RTP of 193 MB)', () => {
    expect(planMemory(23_931_774, 202_814_208)).toEqual({ game: true, rtps: false });
  });

  it('stays within the limits', () => {
    expect(planMemory(150 * MB, 21 * MB)).toEqual({ game: false, rtps: true });
    expect(planMemory(100 * MB, 100 * MB)).toEqual({ game: false, rtps: true });
    expect(planMemory(60 * MB, 0)).toEqual({ game: true, rtps: true });
    expect(planMemory(MEMORY_LIMITS.perArchive, 0).game).toBe(true);
    expect(planMemory(MEMORY_LIMITS.perArchive + 1, 0).game).toBe(false);
  });

  it('can be told to use memory for everything or nothing', () => {
    expect(planMemory(500 * MB, 500 * MB, 'all')).toEqual({ game: true, rtps: true });
    expect(planMemory(1, 1, 'none')).toEqual({ game: false, rtps: false });
  });
});

describe('stored zips', () => {
  function storedZip(files: Array<[string, Uint8Array]>): Uint8Array {
    const parts: Uint8Array[] = [];
    const entries: ZipEntry[] = [];
    let pos = 0;
    for (const [name, data] of files) {
      const crc = crc32(data);
      const head = localHeader(name, data.length, crc);
      expect(head.length).toBe(localHeaderSize(name));
      entries.push({ name, size: data.length, crc, offset: pos });
      parts.push(head, data);
      pos += head.length + data.length;
    }
    parts.push(centralDirectory(entries, pos));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  it('can be read by other zip tools, with UTF-8 names', () => {
    const files: Array<[string, Uint8Array]> = [
      ['Game.ini', ascii('[Game]\r\nTitle=Test\r\n')],
      ['Graphics/Titles/タイトル.png', new Uint8Array([137, 80, 78, 71, 0, 255])],
      ['Audio/SE/empty.ogg', new Uint8Array(0)],
    ];
    const read = unzipSync(storedZip(files));
    expect(Object.keys(read).sort()).toEqual(files.map(([n]) => n).sort());
    for (const [name, data] of files) expect([...read[name]]).toEqual([...data]);
  });

  it('refuses more files than a plain zip can list', () => {
    const many: ZipEntry[] = Array.from({ length: 65_536 }, () => ({ name: 'a', size: 0, crc: 0, offset: 0 }));
    expect(() => centralDirectory(many, 0)).toThrow(/Too many files/);
    expect(() => centralDirectory([{ name: 'a', size: 0, crc: 0, offset: 0 }], 0xffffffff)).toThrow(/too big/);
  });
});

/** Enough of the engine's file system for the save folder. Times are whole seconds, as the engine gives them. */
function fakeFs() {
  const files = new Map<string, { data: Uint8Array; mtime: number }>();
  const dirs = new Set<string>(['/']);
  const parent = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
  const now = () => Math.floor(Date.now() / 1000);
  const fs: EmscriptenFS = {
    mkdirTree(p) {
      let cur = '';
      for (const part of p.split('/').filter(Boolean)) dirs.add((cur += '/' + part));
    },
    createPath: () => '',
    createDataFile: () => {},
    writeFile(p, data) {
      if (!dirs.has(parent(p))) throw new Error(`No folder for ${p}`);
      files.set(p, { data: typeof data === 'string' ? ascii(data) : data.slice(), mtime: now() });
    },
    readFile(p) {
      const f = files.get(p);
      if (!f) throw new Error(`No file ${p}`);
      return f.data.slice();
    },
    readdir(p) {
      if (!dirs.has(p)) throw new Error(`No folder ${p}`);
      const names = ['.', '..'];
      for (const k of [...dirs, ...files.keys()]) if (k !== p && parent(k) === p) names.push(k.slice(k.lastIndexOf('/') + 1));
      return names;
    },
    stat(p) {
      const f = files.get(p);
      if (f) return { size: f.data.length, mtime: f.mtime, mode: 0o100644 };
      if (dirs.has(p)) return { size: 0, mtime: 0, mode: 0o40755 };
      throw new Error(`Nothing at ${p}`);
    },
    findObject: (p) => (files.has(p) ? { isFolder: false } : dirs.has(p) ? { isFolder: true } : null),
    rename(a, b) {
      const f = files.get(a);
      if (!f) throw new Error(`No file ${a}`);
      files.delete(a);
      files.set(b, f);
    },
    unlink: (p) => void files.delete(p),
    chmod: () => {},
  };
  return { fs, files };
}

describe('keeping the save folder and the app in step', () => {
  const dir = '/rgss/saves/mkxp-z/Saves/Crysalis-';
  const stored = (key: string, v: unknown): SaveRow => ({ area: 'fs', key, entry: { v, t: 1 } });
  const lastChanges = () => vi.mocked(applySaveChanges).mock.calls.at(-1)?.[1] as SaveChange[];

  beforeEach(() => {
    vi.mocked(getSaves).mockReset().mockResolvedValue([]);
    vi.mocked(applySaveChanges).mockReset().mockResolvedValue();
  });

  it('writes the stored saves into the folder before the game starts', async () => {
    const { fs, files } = fakeFs();
    vi.mocked(getSaves).mockResolvedValue([
      stored('/game/Save1.rvdata2', new Uint8Array([1, 2, 3])),
      stored('/game/sub/Save2.rvdata2', new Uint8Array([4, 5]).buffer),
      stored('/game/../evil', new Uint8Array([6])),
      stored('/game/Note.txt', 'text is not a save file'),
    ]);
    const sync = new SaveSync(fs, 'g1', dir);
    expect(await sync.fill()).toBe(2);
    expect(getSaves).toHaveBeenCalledWith('g1', 'fs');
    expect([...files.keys()].sort()).toEqual([`${dir}/Save1.rvdata2`, `${dir}/sub/Save2.rvdata2`]);
    expect([...files.get(`${dir}/sub/Save2.rvdata2`)!.data]).toEqual([4, 5]);
    // Nothing changed since: nothing to store.
    expect(await sync.sync()).toBe(0);
    expect(applySaveChanges).not.toHaveBeenCalled();
  });

  it('waits for a sync under way, which then looks once more', async () => {
    const { fs, files } = fakeFs();
    const sync = new SaveSync(fs, 'g1', dir);
    await sync.fill();
    let release = () => {};
    vi.mocked(applySaveChanges).mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    fs.writeFile(`${dir}/Save1.rvdata2`, new Uint8Array([1]));
    const first = sync.sync();
    await Promise.resolve();
    // The game saves again while the first copy is being stored, and the page is left right away.
    fs.writeFile(`${dir}/Save2.rvdata2`, new Uint8Array([2]));
    let leaving = false;
    const second = sync.sync().then((n) => {
      leaving = true;
      return n;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(leaving).toBe(false);
    release();
    expect(await second).toBe(2);
    expect(await first).toBe(2);
    expect(lastChanges().map((c) => c.key)).toEqual(['/game/Save2.rvdata2']);
    expect(files.size).toBe(2);
  });

  it('stores new, changed and deleted saves', async () => {
    const { fs, files } = fakeFs();
    vi.mocked(getSaves).mockResolvedValue([stored('/game/Save1.rvdata2', new Uint8Array([1, 2, 3]))]);
    const sync = new SaveSync(fs, 'g1', dir);
    await sync.fill();

    fs.writeFile(`${dir}/Save2.rvdata2`, new Uint8Array([9, 9]));
    // Same size, same second: only the contents tell.
    fs.writeFile(`${dir}/Save1.rvdata2`, new Uint8Array([3, 2, 1]));
    expect(await sync.sync()).toBe(2);
    const changes = lastChanges();
    expect(changes.map((c) => c.key).sort()).toEqual(['/game/Save1.rvdata2', '/game/Save2.rvdata2']);
    const save1 = changes.find((c) => c.key === '/game/Save1.rvdata2')!;
    expect(save1.area).toBe('fs');
    expect([...(save1.entry!.v as Uint8Array)]).toEqual([3, 2, 1]);

    // A deleted save is removed from the store once it has been missing twice in a row.
    files.delete(`${dir}/Save2.rvdata2`);
    expect(await sync.sync()).toBe(0);
    expect(await sync.sync()).toBe(1);
    expect(lastChanges()).toEqual([{ area: 'fs', key: '/game/Save2.rvdata2', entry: null }]);
    expect(await sync.sync()).toBe(0);
  });

  it("keeps the stored saves when the save folder can't be read", async () => {
    const { fs } = fakeFs();
    vi.mocked(getSaves).mockResolvedValue([stored('/game/Save1.rvdata2', new Uint8Array([1, 2, 3]))]);
    const sync = new SaveSync(fs, 'g1', dir);
    await sync.fill();
    const readdir = fs.readdir;
    fs.readdir = () => {
      throw new Error('busy');
    };
    for (let i = 0; i < 3; i++) expect(await sync.sync()).toBe(0);
    expect(applySaveChanges).not.toHaveBeenCalled();
    fs.readdir = readdir;
    expect(await sync.sync()).toBe(0);
  });

  it("keeps the stored copy of a save that couldn't be moved to the engine's folder", async () => {
    const { fs } = fakeFs();
    vi.mocked(getSaves).mockResolvedValue([stored('/game/Save1.rvdata2', new Uint8Array([1, 2, 3]))]);
    const sync = new SaveSync(fs, 'g1', dir);
    await sync.fill();
    fs.rename = () => {
      throw new Error('no');
    };
    sync.moveTo('/rgss/saves/mkxp-z/Saves/Other-');
    for (let i = 0; i < 3; i++) await sync.sync();
    expect(applySaveChanges).not.toHaveBeenCalled();
  });

  it('does not reread old files that kept their size and time', async () => {
    const { fs, files } = fakeFs();
    vi.mocked(getSaves).mockResolvedValue([stored('/game/Save1.rxdata', new Uint8Array([1, 2, 3]))]);
    const sync = new SaveSync(fs, 'g1', dir);
    await sync.fill();
    files.get(`${dir}/Save1.rxdata`)!.mtime -= 60;
    await sync.sync(); // learns the new time
    const read = vi.spyOn(fs, 'readFile');
    expect(await sync.sync()).toBe(0);
    expect(read).not.toHaveBeenCalled();
  });

  it('moves the saves when the engine uses another folder', async () => {
    const { fs, files } = fakeFs();
    vi.mocked(getSaves).mockResolvedValue([stored('/game/Save1.rxdata', new Uint8Array([1]))]);
    const sync = new SaveSync(fs, 'g1', '/rgss/saves/mkxp-z/Saves/Guess-');
    await sync.fill();
    sync.moveTo(dir);
    expect(sync.folder).toBe(dir);
    expect([...files.keys()]).toEqual([`${dir}/Save1.rxdata`]);
    expect(await sync.sync()).toBe(0);
    fs.writeFile(`${dir}/Save2.rxdata`, new Uint8Array([2]));
    expect(await sync.sync()).toBe(1);
    expect(lastChanges()[0].key).toBe('/game/Save2.rxdata');
  });
});
