// RTPs the player adds in Settings: telling which RTP a zip holds, and 2000/2003 games using one.
import { describe, expect, it } from 'vitest';
import { buildIndexJson } from '../src/runtime/easyrpg/index-json';
import { detectRtp, rm2kRtpOrder } from '../src/shared/rtp';

const many = (prefix: string, folder: string, n = 12) => Array.from({ length: n }, (_, i) => `${prefix}${folder}/File${i}.png`);

describe('detectRtp', () => {
  it('finds the XP RTP (Autotiles) inside a folder, keeping only its asset folders', () => {
    const paths = ['Standard/Setup.exe', ...many('Standard/', 'Graphics/Autotiles'), 'Standard/Audio/BGM/001-Battle01.mid', 'Standard/Fonts/x.ttf'];
    const r = detectRtp(paths);
    expect(r).toMatchObject({ kind: 'Standard', root: 'Standard/' });
    if ('error' in r) throw new Error();
    expect(r.keep.map((k) => k.rel)).toContain('Audio/BGM/001-Battle01.mid');
    expect(r.keep.map((k) => k.rel)).not.toContain('Setup.exe');
  });

  it('tells VX Ace (Tilesets) from VX (tiles in System)', () => {
    expect(detectRtp([...many('RPGVXAce/', 'Graphics/Tilesets'), ...many('RPGVXAce/', 'Graphics/System')])).toMatchObject({ kind: 'RPGVXAce' });
    expect(detectRtp([...many('', 'Graphics/Characters'), 'Graphics/System/TileA1.png'])).toMatchObject({ kind: 'RPGVX', root: '' });
  });

  it('tells 2003 (battle folders) from 2000', () => {
    expect(detectRtp([...many('RTP/', 'CharSet'), ...many('RTP/', 'Music')])).toMatchObject({ kind: '2000', root: 'RTP/' });
    expect(detectRtp([...many('', 'CharSet'), ...many('', 'BattleCharSet')])).toMatchObject({ kind: '2003' });
  });

  it('refuses games and things that are not RTPs', () => {
    expect(detectRtp(['Game/Game.ini', 'Game/Game.rgss3a', ...many('Game/', 'Graphics/Tilesets')])).toEqual({ error: 'is-game' });
    expect(detectRtp(['Game/RPG_RT.ldb', ...many('Game/', 'CharSet')])).toEqual({ error: 'is-game' });
    expect(detectRtp(['readme.txt', 'Setup.exe'])).toEqual({ error: 'not-rtp' });
  });
});

describe('2000/2003 games with an RTP', () => {
  it('uses the 2003 RTP first for 2003 games', () => {
    expect(rm2kRtpOrder(['RPG_RT.ldb', 'CharSet/a.png'])).toEqual(['2000', '2003']);
    expect(rm2kRtpOrder(['RPG_RT.ldb', 'Battle2/a.png'])).toEqual(['2003', '2000']);
    expect(rm2kRtpOrder(['RPG_RT.ldb'], 'rpg2k3e')).toEqual(['2003', '2000']);
  });

  it("adds the RTP's files to the index, never over the game's own (in any extension)", () => {
    const j = JSON.parse(buildIndexJson(['RPG_RT.ldb', 'charset/Hero.png', 'Music/Town.mid'], new Date(0), ['CharSet/Hero.bmp', 'CharSet/Monster.png', 'Music/Town.ogg', 'Sound/Bell.wav']));
    expect(j.cache.charset).toEqual({ _dirname: 'charset', hero: 'Hero.png', monster: 'Monster.png' });
    expect(j.cache.music.town).toBe('Town.mid');
    expect(j.cache.sound).toEqual({ _dirname: 'Sound', bell: 'Bell.wav' });
  });
});
