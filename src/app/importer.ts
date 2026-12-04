/** Adds a game to the library: runs the import worker, then makes the cover and imports PC saves. */
import type { ImportErrorCode, ImportMessage, ImportPhase, ImportResult, ImportSource } from '../import/protocol';
import { deleteGameRecords, deleteMeta, getManifest, listGames, putGame } from '../shared/db';
import { removeGameFiles, removeGameFilesStepwise, storedGameIds } from '../shared/opfs';
import { listRtps } from '../shared/rtp';
import type { Engine, GameRecord } from '../shared/types';
import { makeCover } from './covers';
import { applyGameBackup } from './game-backup';
import { importPcSaves } from './saves';

export interface ImportProgress {
  phase: ImportPhase;
  done: number;
  total: number;
  file?: string;
}

export class ImportFailure extends Error {
  constructor(
    readonly code: ImportErrorCode | 'cancelled',
    message: string,
    readonly engine?: Engine,
    readonly detail?: string,
  ) {
    super(message);
  }
}

export interface ImportOutcome {
  game: GameRecord;
  result: ImportResult;
  /** Saves that came from the PC version's save folder. */
  savesImported: number;
  /** Set when the file was a backup made by the app: how many saved items came back. */
  restoredSaves?: number;
}

export interface RunningImport {
  done: Promise<ImportOutcome>;
  cancel(): void;
}

function newGameId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('') + Date.now().toString(36).slice(-4);
}

const LOCK_PREFIX = 'rpgp-import-';
/** Seconds without any progress before an import is given up as stuck. */
const STALL_SECONDS = 90;

export function importGame(file: ImportSource, onProgress: (p: ImportProgress) => void): RunningImport {
  return runImport(file, onProgress, {}, (gameId, result) => finish(gameId, file, result));
}

/**
 * Runs the import worker into a new folder. `finish` runs once the files are in;
 * the folder is removed again if it fails. `rtp` imports an RTP instead of a game.
 */
export function runImport<T>(
  file: ImportSource,
  onProgress: (p: ImportProgress) => void,
  opts: { rtp?: boolean },
  finishFn: (gameId: string, result: ImportResult) => Promise<T>,
): { done: Promise<T>; cancel(): void } {
  const gameId = newGameId();
  const worker = new Worker(new URL('../import/worker.ts', import.meta.url), { type: 'module', name: 'import' });
  let settled = false;
  /** The files are in and `finishFn` is running. */
  let finishing = false;
  let cancelAfterFinish = false;
  let rejectFn: (e: unknown) => void = () => {};
  let idleTicks = 0;
  let watchdog: ReturnType<typeof setInterval> | undefined;

  const done = new Promise<T>((resolve, reject) => {
    rejectFn = reject;
    const fail = async (err: ImportFailure) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      await cleanup(gameId);
      reject(err);
    };
    // Counts timer ticks rather than clock time, so a phone that put the app
    // to sleep mid-import doesn't count the sleep as a stall.
    watchdog = setInterval(() => {
      if (++idleTicks * 5 >= STALL_SECONDS) {
        void fail(new ImportFailure('failed', 'The import stopped making progress. Please try again; if it keeps happening, restart the app first.'));
      }
    }, 5000);
    worker.onmessage = async (e: MessageEvent<ImportMessage>) => {
      const m = e.data;
      idleTicks = 0;
      if (m.type === 'progress') {
        onProgress(m);
      } else if (m.type === 'error') {
        await fail(new ImportFailure(m.code, m.message, m.engine, m.detail));
      } else if (m.type === 'done') {
        clearInterval(watchdog);
        worker.terminate();
        finishing = true;
        try {
          const outcome = await finishFn(gameId, m.result);
          if (cancelAfterFinish) {
            // Cancelled during the last step: take out what that step just added.
            settled = true;
            await cleanup(gameId);
            rejectFn(new ImportFailure('cancelled', 'Import cancelled.'));
            return;
          }
          settled = true;
          resolve(outcome);
        } catch (err) {
          await fail(new ImportFailure('failed', String((err as Error)?.message ?? err)));
        }
      }
    };
    worker.onerror = (e) => {
      e.preventDefault();
      void fail(new ImportFailure('failed', e.message || 'The import stopped unexpectedly.'));
    };
  });

  void done.catch(() => {}).finally(() => clearInterval(watchdog));
  // Marks this game's folder as in use, so another tab's cleanup leaves it alone.
  void navigator.locks?.request(LOCK_PREFIX + gameId, () => done.catch(() => {})).catch(() => {});
  worker.postMessage({ type: 'start', file, gameId, rtp: opts.rtp });
  return {
    done,
    cancel() {
      if (settled) return;
      if (finishing) {
        // The files are in and the last step is writing the library entry. Removing
        // them under it would leave an entry with no files, so a game is removed
        // once that step ends. An RTP's last step replaces the one before it and
        // can't be taken back: it completes.
        if (!opts.rtp) cancelAfterFinish = true;
        return;
      }
      settled = true;
      worker.terminate();
      void cleanup(gameId);
      rejectFn(new ImportFailure('cancelled', 'Import cancelled.'));
    },
  };
}

async function cleanup(gameId: string) {
  await Promise.allSettled([removeGameFiles(gameId), deleteGameRecords(gameId)]);
}

/**
 * Removes files left behind by imports that never finished, for example when
 * the phone closed the app halfway through. Games still being added in another
 * tab hold a lock and are left alone. Without locks we can't tell, so we wait.
 */
export async function sweepUnfinishedImports(): Promise<number> {
  if (!navigator.locks?.query) return 0;
  const stored = await storedGameIds();
  if (stored.length === 0) return 0;
  const known = new Set((await listGames()).map((g) => g.id));
  // 2000/2003 RTPs keep their files in a game-like folder.
  for (const r of await listRtps()) if (r.storeId) known.add(r.storeId);
  const state = await navigator.locks.query();
  const busy = new Set(
    [...(state.held ?? []), ...(state.pending ?? [])]
      .map((l) => l.name ?? '')
      .filter((n) => n.startsWith(LOCK_PREFIX))
      .map((n) => n.slice(LOCK_PREFIX.length)),
  );
  let removed = 0;
  for (const id of stored) {
    if (known.has(id) || busy.has(id)) continue;
    await cleanup(id);
    removed++;
  }
  return removed;
}

async function finish(gameId: string, file: ImportSource, result: ImportResult): Promise<ImportOutcome> {
  const game: GameRecord = {
    id: gameId,
    title: result.title,
    engine: result.engine,
    engineVersion: result.engineVersion,
    addedAt: Date.now(),
    sizeBytes: result.sizeBytes,
    fileCount: result.fileCount,
    entry: result.entry,
    sourceName: file.name,
    mzGameId: result.system.mzGameId,
    encrypted: { images: !!result.system.hasEncryptedImages, audio: !!result.system.hasEncryptedAudio },
    warnings: result.warnings.length ? result.warnings : undefined,
  };
  const manifest = await getManifest(gameId);
  if (manifest) {
    const cover = await makeCover(gameId, manifest, result.system).catch(() => undefined);
    if (cover) {
      game.cover = cover.bytes;
      game.coverFit = cover.fit;
    }
  }
  await putGame(game);
  const savesImported = await importPcSaves(game, result.pcSaves).catch(() => 0);
  let restoredSaves: number | undefined;
  if (result.backup) {
    const restored = await applyGameBackup(game, result.backup);
    restoredSaves = restored.saves;
    result.warnings.push(...restored.notes);
  }
  // Ask the browser not to clear our storage when space runs low.
  void navigator.storage?.persist?.().catch(() => false);
  return { game, result, savesImported, restoredSaves };
}

/** Removes a game, its files, its saves and any databases it made. */
/**
 * Removes a game, its saves and its settings. `onProgress` gets how many of
 * its files are gone so far.
 */
export async function deleteGame(gameId: string, onProgress?: (filesDone: number) => void): Promise<void> {
  let done = 0;
  if (onProgress) await removeGameFilesStepwise(gameId, () => onProgress(++done));
  await removeGameFiles(gameId);
  await deleteGameRecords(gameId);
  // Per-game settings kept outside the game's record.
  await Promise.allSettled([deleteMeta(`controls:${gameId}`), deleteMeta(`touch-layout:${gameId}`), deleteMeta(`sync-reads:${gameId}`), deleteMeta(`saves-before-sync:${gameId}`)]);
  try {
    const dbs = await indexedDB.databases?.();
    for (const d of dbs ?? []) {
      if (d.name?.startsWith(`game:${gameId}:`)) indexedDB.deleteDatabase(d.name);
    }
  } catch {
    // databases() is missing in some browsers; leftovers are harmless
  }
}
