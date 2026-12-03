import { describe, expect, it } from 'vitest';
import { agoText, sortBackupFiles } from '../src/shared/backup-files';

const file = (name: string) => new File(['x'], name);

describe('sortBackupFiles', () => {
  it('tells games, saves, RTPs and settings apart by name', () => {
    const s = sortBackupFiles(
      [
        'My Game.zip',
        'My Game saves.zip',
        'Other (2).zip',
        'Other (2) saves.zip',
        'Old One backup 2026-12-03 21-40.zip',
        'Old One saves 2026-12-03 21-41.zip',
        'RPG Maker XP RTP.zip',
        'RPG Maker 2003 RTP.zip',
        'RPG Player settings.json',
        'notes.txt',
      ].map(file),
    );
    expect(s.games.map((g) => g.base)).toEqual(['my game', 'other (2)', 'old one']);
    expect(s.saves.map((g) => g.base)).toEqual(['my game', 'other (2)', 'old one']);
    expect(s.rtps.map((r) => r.kind)).toEqual(['Standard', '2003']);
    expect(s.settings.map((f) => f.name)).toEqual(['RPG Player settings.json']);
  });
});

describe('agoText', () => {
  it('reads plainly', () => {
    const now = 1_000_000_000_000;
    expect(agoText(undefined, now)).toBe('never');
    expect(agoText(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(agoText(now - 3 * 3600_000, now)).toBe('3 hours ago');
    expect(agoText(now - 8 * 86400_000, now)).toBe('8 days ago');
  });
});
