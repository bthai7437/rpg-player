import { describe, expect, it } from 'vitest';
import { makeFilterContext, pcSaveKind, shouldSkip } from '../src/import/filter';
import { detectEngine } from '../src/shared/engines';
import { contentType } from '../src/shared/mime';
import { audioAlternative, basename, decodeUrlPath, dirname, extname, normalizeRelPath } from '../src/shared/paths';
import { injectIntoHead, scriptJson } from '../src/sw/inject';

describe('paths', () => {
  it('cleans up archive and URL paths', () => {
    expect(normalizeRelPath('a\\b/../c')).toBe('a/c');
    expect(normalizeRelPath('./a//b/')).toBe('a/b');
    expect(normalizeRelPath('../outside')).toBeNull();
    expect(normalizeRelPath('a/../../outside')).toBeNull();
    // macOS writes "é" as e + accent; it must equal the Windows form.
    expect(normalizeRelPath('café.png')).toBe('café.png');
  });

  it('finds extensions and names', () => {
    expect(extname('img/Title.PNG')).toBe('.png');
    expect(extname('.hidden')).toBe('');
    expect(extname('ends.')).toBe('');
    expect(extname('dir.x/file')).toBe('');
    expect(extname('audio/bgm/Theme.ogg_')).toBe('.ogg_');
    expect(basename('a/b/c.txt')).toBe('c.txt');
    expect(dirname('a/b/c.txt')).toBe('a/b/');
    expect(dirname('c.txt')).toBe('');
  });

  it('decodes URL paths, tolerating bad escapes', () => {
    expect(decodeUrlPath('img/%E3%82%BF%E3%82%A4%E3%83%88%E3%83%AB.png')).toBe('img/タイトル.png');
    expect(decodeUrlPath('img/100%.png')).toBe('img/100%.png');
    expect(decodeUrlPath('a%2F..%2F..%2Fx')).toBeNull();
  });

  it('suggests the other audio format', () => {
    expect(audioAlternative('audio/bgm/Battle1.ogg')).toBe('audio/bgm/Battle1.m4a');
    expect(audioAlternative('audio/se/Cursor.m4a')).toBe('audio/se/Cursor.ogg');
    expect(audioAlternative('audio/bgm/x.rpgmvo')).toBe('audio/bgm/x.rpgmvm');
    expect(audioAlternative('audio/bgm/x.ogg_')).toBe('audio/bgm/x.m4a_');
    expect(audioAlternative('img/x.png')).toBeNull();
  });

  it('labels file types', () => {
    expect(contentType('index.html')).toMatch(/^text\/html/);
    expect(contentType('js/rmmz_core.js')).toMatch(/javascript/);
    expect(contentType('audio/bgm/a.ogg')).toBe('audio/ogg');
    expect(contentType('audio/bgm/a.m4a')).toBe('audio/mp4');
    expect(contentType('img/a.rpgmvp')).toBe('application/octet-stream');
  });
});

describe('detectEngine', () => {
  it('finds an MV game inside the PC release folder', () => {
    const d = detectEngine([
      'Game/Game.exe',
      'Game/nw.dll',
      'Game/package.json',
      'Game/www/index.html',
      'Game/www/js/rpg_core.js',
      'Game/www/data/System.json',
    ]);
    expect(d).toMatchObject({ engine: 'mv', root: 'Game/www/', entry: 'index.html' });
  });

  it('finds an MZ game at the top of the archive', () => {
    const d = detectEngine(['index.html', 'js/rmmz_core.js', 'data/System.json', 'nw.dll']);
    expect(d).toMatchObject({ engine: 'mz', root: '', entry: 'index.html' });
  });

  it('keeps the original letter case of the entry page', () => {
    const d = detectEngine(['WWW/Index.HTML', 'WWW/JS/RPG_CORE.JS']);
    expect(d).toMatchObject({ engine: 'mv', root: 'WWW/', entry: 'Index.HTML' });
  });

  it('finds MV/MZ games whose core scripts were renamed', () => {
    expect(detectEngine(['g/index.html', 'g/data/System.json', 'g/js/main.js']).engine).toBe('mv');
    expect(detectEngine(['g/index.html', 'g/data/System.json', 'g/js/libs/pako.min.js']).engine).toBe('mz');
  });

  it('recognizes the older engines', () => {
    expect(detectEngine(['Game/RPG_RT.ldb', 'Game/RPG_RT.lmt']).engine).toBe('rm2k');
    expect(detectEngine(['Game/Game.rgss3a', 'Game/Game.exe']).engine).toBe('vxace');
    expect(detectEngine(['Game/Data/Scripts.rvdata']).engine).toBe('vx');
    expect(detectEngine(['Game/Game.rgssad']).engine).toBe('xp');
  });

  it('prefers the outermost game when there are several', () => {
    const d = detectEngine(['www/index.html', 'www/js/rpg_core.js', 'www/backup/www/js/rpg_core.js', 'www/backup/www/index.html']);
    expect(d.root).toBe('www/');
  });

  it('explains why nothing was found', () => {
    expect(detectEngine(['Game.zip'])).toMatchObject({ engine: 'unknown', hint: 'nested-archive', innerArchive: 'Game.zip' });
    expect(detectEngine(['Setup.exe', 'readme.txt'])).toMatchObject({ engine: 'unknown', hint: 'exe-only' });
    expect(detectEngine(['readme.txt'])).toMatchObject({ engine: 'unknown', hint: 'nothing' });
  });
});

describe('import filter', () => {
  const nw = makeFilterContext(['index.html', 'nw.dll', 'js/rmmz_core.js']);
  const plain = makeFilterContext(['index.html', 'js/rpg_core.js']);

  it('leaves out the desktop runtime and system junk', () => {
    expect(nw.nwjsAtRoot).toBe(true);
    expect(plain.nwjsAtRoot).toBe(false);
    for (const p of ['Game.exe', 'nw.dll', 'resources.pak', 'credits.html', 'locales/en-US.pak', 'swiftshader/libEGL.dll', 'icudtl.dat']) {
      expect(shouldSkip(p, nw), p).toBe(true);
    }
    expect(shouldSkip('__MACOSX/img/._a.png', plain)).toBe(true);
    expect(shouldSkip('img/.DS_Store', plain)).toBe(true);
    expect(shouldSkip('img/Thumbs.db', plain)).toBe(true);
  });

  it('keeps the game files', () => {
    for (const p of ['index.html', 'js/rmmz_core.js', 'img/titles1/Castle.png', 'audio/bgm/Theme1.ogg', 'locales/ja.json']) {
      expect(shouldSkip(p, nw), p).toBe(false);
    }
    // Only the runtime's credits page is dropped, not a game's own.
    expect(shouldSkip('credits.html', plain)).toBe(false);
  });

  it('recognizes saves from the PC version', () => {
    expect(pcSaveKind('save/file1.rpgsave')).toBe('mv');
    expect(pcSaveKind('save/global.rpgsave')).toBe('mv');
    expect(pcSaveKind('save/config.rpgsave')).toBe('mv');
    expect(pcSaveKind('save/file12.rmmzsave')).toBe('mz');
    expect(pcSaveKind('save/backup/file1.rpgsave')).toBeNull();
    expect(pcSaveKind('save/file1.rpgsave.bak')).toBeNull();
    expect(pcSaveKind('data/file1.rpgsave')).toBeNull();
  });
});

describe('page injection', () => {
  const snippet = '<script>1</script>';
  it('puts the snippet first inside <head>', () => {
    expect(injectIntoHead('<!DOCTYPE html><html><head><meta charset="UTF-8"></head></html>', snippet)).toBe(
      '<!DOCTYPE html><html><head><script>1</script><meta charset="UTF-8"></head></html>',
    );
    expect(injectIntoHead('<HTML><HEAD lang="ja"><title>x</title>', snippet)).toBe('<HTML><HEAD lang="ja"><script>1</script><title>x</title>');
  });

  it('does not mistake <header> for <head>', () => {
    expect(injectIntoHead('<html><body><header>h</header></body></html>', snippet)).toBe(
      '<html><head><script>1</script></head><body><header>h</header></body></html>',
    );
  });

  it('copes with pages that have no <head> or <html>', () => {
    expect(injectIntoHead('<!doctype html><body>x', snippet)).toBe('<!doctype html><script>1</script><body>x');
    expect(injectIntoHead('<body>x', snippet)).toBe('<script>1</script><body>x');
  });

  it('writes JSON that cannot break out of the script tag', () => {
    const s = scriptJson({ title: '</script><script>alert(1)</script>', sep: '  ' });
    expect(s).not.toContain('</script>');
    expect(s).not.toContain(' ');
    expect(s).not.toContain(' ');
    expect(JSON.parse(s)).toEqual({ title: '</script><script>alert(1)</script>', sep: '  ' });
  });
});
