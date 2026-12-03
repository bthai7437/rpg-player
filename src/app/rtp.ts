/** Adding and removing the RTPs the player owns (Settings). See shared/rtp.ts. */
import type { ImportResult } from '../import/protocol';
import { deleteGameRecords, getManifest } from '../shared/db';
import { removeGameFiles } from '../shared/opfs';
import { isRm2kRtp, listRtps, putRtp, removeRtpRecord, RTP_LABELS, type RtpKind, type RtpRecord } from '../shared/rtp';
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
    // The new archive is written where the old one is, so first make sure it will fit:
    // running out of space halfway would leave neither. (The old one's space comes
    // back as well, so this asks for a little more than is needed.)
    const est = await navigator.storage?.estimate?.().catch(() => undefined);
    if (est?.quota && est.usage !== undefined && est.quota - est.usage < result.sizeBytes * 1.02) {
      throw new Error(`There isn't enough storage space to get this RTP ready (it needs about ${Math.round(result.sizeBytes / 1048576)} MB free).${old ? ' The one you already have was kept.' : ''}`);
    }
    const store = new StoreWorker();
    try {
      await store.run({ op: 'remove', path: note });
      const files = manifest.paths.map((name, index) => ({ index, name, size: manifest.sizes[index] ?? 0 }));
      rec.bytes = await store.run(
        { op: 'build-game', gameId: storeId, files, path: archive, infoPath: note, info: { at: Date.now(), imported: true } },
        (done, total) => onProgress({ phase: 'packing', done, total }),
      );
    } catch (e) {
      // The old archive was being written over, so it is gone too: clear what is
      // left and take it off the list, so Settings doesn't show an RTP that isn't there.
      await store.run({ op: 'remove', path: note }).catch(() => {});
      await store.run({ op: 'remove', path: archive }).catch(() => {});
      if (old) {
        await removeRtpRecord(kind).catch(() => {});
        forgetRtpsInWorker();
        throw new Error(`${(e as Error)?.message ?? e} The ${RTP_LABELS[kind]} you had before was being replaced and is gone too: add it again.`);
      }
      throw e;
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
