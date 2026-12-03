/** Adding and removing the RTPs the player owns (Settings). See shared/rtp.ts. */
import type { ImportResult } from '../import/protocol';
import { deleteGameRecords, getManifest } from '../shared/db';
import { removeGameFiles } from '../shared/opfs';
import { isRm2kRtp, listRtps, putRtp, removeRtpRecord, type RtpKind, type RtpRecord } from '../shared/rtp';
import { OPFS } from '../runtime/rgss/plan';
import { StoreWorker } from '../runtime/rgss/store';
import { runImport, type ImportProgress } from './importer';
import { forgetRtpsInWorker } from './sw-client';

export type RtpProgress = ImportProgress | { phase: 'packing'; done: number; total: number };

/** Where an XP/VX/VX Ace RTP's archive lives, and the note that says it is complete (read by runtime/rgss/files.ts). */
export function rgssRtpPaths(kind: RtpKind): { archive: string[]; note: string[] } {
  return { archive: [...OPFS.rtpDir, `${kind}.mkxpz`], note: [...OPFS.rtpInfoDir, `${kind}.json`] };
}

/** Adds an RTP from a zip (or rar, 7z), replacing one of the same kind. */
export function importRtp(file: File, onProgress: (p: RtpProgress) => void): { done: Promise<RtpRecord>; cancel(): void } {
  return runImport(file, onProgress, { rtp: true }, (storeId, result) => finishRtp(storeId, file, result, onProgress));
}

async function finishRtp(storeId: string, file: File, result: ImportResult, onProgress: (p: RtpProgress) => void): Promise<RtpRecord> {
  const kind = result.rtp;
  if (!kind) throw new Error('This is not an RTP.');
  const manifest = await getManifest(storeId);
  if (!manifest) throw new Error('The RTP files went missing.');
  const old = (await listRtps()).find((r) => r.kind === kind);
  const rec: RtpRecord = { kind, addedAt: Date.now(), files: result.fileCount, bytes: result.sizeBytes, sourceName: file.name };

  if (isRm2kRtp(kind)) {
    // 2000/2003: the files stay where the import put them; the service worker serves them.
    rec.storeId = storeId;
    await putRtp(rec);
    if (old?.storeId && old.storeId !== storeId) await dropStore(old.storeId);
  } else {
    // XP/VX/VX Ace: one archive where the game page looks for RTPs; the loose files go.
    const { archive, note } = rgssRtpPaths(kind);
    const store = new StoreWorker();
    try {
      await store.run({ op: 'remove', path: note });
      const files = manifest.paths.map((name, index) => ({ index, name, size: manifest.sizes[index] ?? 0 }));
      rec.bytes = await store.run(
        { op: 'build-game', gameId: storeId, files, path: archive, infoPath: note, info: { at: Date.now(), imported: true } },
        (done, total) => onProgress({ phase: 'packing', done, total }),
      );
    } finally {
      store.close();
    }
    await putRtp(rec);
    await dropStore(storeId);
  }
  forgetRtpsInWorker();
  return rec;
}

async function dropStore(storeId: string): Promise<void> {
  await Promise.allSettled([removeGameFiles(storeId), deleteGameRecords(storeId)]);
}

/** Removes an RTP from this device. */
export async function removeRtp(rec: RtpRecord): Promise<void> {
  await removeRtpRecord(rec.kind);
  if (rec.storeId) await dropStore(rec.storeId);
  if (!isRm2kRtp(rec.kind)) {
    const { archive, note } = rgssRtpPaths(rec.kind);
    const store = new StoreWorker();
    try {
      await store.run({ op: 'remove', path: note });
      await store.run({ op: 'remove', path: archive });
    } finally {
      store.close();
    }
  }
  forgetRtpsInWorker();
}
