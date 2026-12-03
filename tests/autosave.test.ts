import { describe, expect, it, vi } from 'vitest';
import { AUTOSAVE_AREA, AUTOSAVE_KEY, autosaveTimeText, isAutosave, makeAutosave } from '../src/shared/autosave';
import type { GameRecord, SaveArea } from '../src/shared/types';

// The saves store, kept in memory for these tests.
const store = new Map<string, { area: SaveArea; key: string; entry: { v: unknown; t: number } }>();
vi.mock('../src/shared/db', () => ({
  getSaves: async () => [...store.values()],
  putSave: async () => {},
  replaceSaves: async (_id: string, rows: Array<{ area: SaveArea; key: string; value: unknown }>) => {
    store.clear();
    for (const r of rows) store.set(`${r.area}/${r.key}`, { area: r.area, key: r.key, entry: { v: r.value, t: 1 } });
  },
}));

const { restoreIndexed, savesBackupFiles } = await import('../src/app/saves');

const game = { id: 'g1', title: 'Test', engine: 'mv' } as GameRecord;

describe('autosave', () => {
  it('is kept in save backups, without a PC copy, and comes back on restore', async () => {
    store.clear();
    const auto = makeAutosave('{"player":{"_x":7}}', 1_700_000_000_000);
    store.set('ls/RPG File1', { area: 'ls', key: 'RPG File1', entry: { v: 'abc', t: 1 } });
    store.set(`${AUTOSAVE_AREA}/${AUTOSAVE_KEY}`, { area: AUTOSAVE_AREA, key: AUTOSAVE_KEY, entry: { v: auto, t: 1 } });

    const files = (await savesBackupFiles(game))!;
    expect(Object.keys(files)).toContain('save/file1.rpgsave');
    expect(Object.keys(files).filter((f) => f.startsWith('save/'))).toHaveLength(1);

    store.clear();
    expect(await restoreIndexed(game, files, 'rpg-player-saves.json')).toBe(2);
    const back = store.get(`${AUTOSAVE_AREA}/${AUTOSAVE_KEY}`)?.entry.v;
    expect(isAutosave(back)).toBe(true);
    expect(back).toEqual(auto);
  });

  it('checks what it reads', () => {
    expect(isAutosave(makeAutosave('{}'))).toBe(true);
    expect(isAutosave({ format: 'rpgp-autosave', savedAt: 1 })).toBe(false);
    expect(isAutosave('text')).toBe(false);
    expect(isAutosave(null)).toBe(false);
  });

  it('says when it was saved', () => {
    const now = new Date(2026, 11, 3, 22, 0).getTime();
    expect(autosaveTimeText(new Date(2026, 11, 3, 21, 40).getTime(), now)).toMatch(/^Today, /);
    expect(autosaveTimeText(new Date(2026, 11, 2, 8, 2).getTime(), now)).toMatch(/^Yesterday, /);
    expect(autosaveTimeText(new Date(2026, 10, 20, 8, 2).getTime(), now)).not.toMatch(/Today|Yesterday|2026/);
    expect(autosaveTimeText(new Date(2025, 10, 20, 8, 2).getTime(), now)).toMatch(/2025/);
  });
});
