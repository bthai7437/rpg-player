import { afterEach, describe, expect, it, vi } from 'vitest';
import { upgradeCovers, type Cover } from '../src/app/covers';
import type { GameRecord } from '../src/shared/types';

/** A cover Blob whose file Safari deleted: reading it fails like it does there. */
class LostBlob extends Blob {
  override arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.reject(new DOMException('The object can not be found here.', 'NotFoundError'));
  }
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

function game(id: string, extra: Partial<GameRecord> = {}): GameRecord {
  return { id, title: `Game ${id}`, engine: 'mz', addedAt: 1, sizeBytes: 1, fileCount: 1, entry: 'index.html', ...extra };
}

function fakes(rebuilt?: Cover | Error) {
  const saved: GameRecord[] = [];
  const save = vi.fn(async (g: GameRecord) => {
    saved.push(structuredClone(g));
  });
  const rebuild = vi.fn(async () => {
    if (rebuilt instanceof Error) throw rebuilt;
    return rebuilt;
  });
  return { saved, deps: { save, rebuild } };
}

describe('upgradeCovers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('turns a cover stored as a Blob into bytes and saves the record', async () => {
    const g = game('a', { cover: new Blob([JPEG], { type: 'image/jpeg' }), coverFit: 'cover' });
    const { saved, deps } = fakes();
    expect(await upgradeCovers([g], deps)).toBe(1);
    expect(g.cover).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(g.cover as ArrayBuffer)).toEqual(JPEG);
    expect(g.coverFit).toBe('cover');
    expect(deps.rebuild).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
    expect(saved[0].cover).toBeInstanceOf(ArrayBuffer);
  });

  it('makes a lost cover again from the game files', async () => {
    const g = game('b', { cover: new LostBlob([JPEG]), coverFit: 'cover' });
    const fresh: Cover = { bytes: new Uint8Array([9, 9, 9]).buffer, fit: 'contain' };
    const { saved, deps } = fakes(fresh);
    expect(await upgradeCovers([g], deps)).toBe(1);
    expect(deps.rebuild).toHaveBeenCalledWith(g);
    expect(g.cover).toBe(fresh.bytes);
    expect(g.coverFit).toBe('contain');
    expect(saved[0].cover).toBeInstanceOf(ArrayBuffer);
  });

  it('treats an empty cover as lost', async () => {
    const g = game('c', { cover: new Blob([]), coverFit: 'cover' });
    const fresh: Cover = { bytes: JPEG.slice().buffer, fit: 'cover' };
    const { deps } = fakes(fresh);
    await upgradeCovers([g], deps);
    expect(deps.rebuild).toHaveBeenCalledOnce();
    expect(g.cover).toBe(fresh.bytes);
  });

  it('removes a lost cover that cannot be made again, so the card shows the letter', async () => {
    for (const outcome of [undefined, new Error('no title picture')]) {
      const g = game('d', { cover: new LostBlob([JPEG]), coverFit: 'cover' });
      const { saved, deps } = fakes(outcome);
      expect(await upgradeCovers([g], deps)).toBe(1);
      expect('cover' in g).toBe(false);
      expect('coverFit' in g).toBe(false);
      expect(saved).toHaveLength(1);
      expect(saved[0].cover).toBeUndefined();
    }
  });

  it('leaves covers already stored as bytes, and games without one, alone', async () => {
    const bytes = JPEG.slice().buffer;
    const games = [game('e', { cover: bytes, coverFit: 'cover' }), game('f')];
    const { deps } = fakes();
    expect(await upgradeCovers(games, deps)).toBe(0);
    expect(games[0].cover).toBe(bytes);
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.rebuild).not.toHaveBeenCalled();
  });

  it('carries on with the other games when one cannot be saved', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const games = [game('g', { cover: new Blob([JPEG]) }), game('h', { cover: new Blob([JPEG]) })];
    const { deps } = fakes();
    deps.save.mockRejectedValueOnce(new Error('QuotaExceededError'));
    expect(await upgradeCovers(games, deps)).toBe(2);
    expect(deps.save).toHaveBeenCalledTimes(2);
    expect(games.every((g) => g.cover instanceof ArrayBuffer)).toBe(true);
  });
});
