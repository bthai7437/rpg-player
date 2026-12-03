/** Messages between the XP/VX/VX Ace game page and its storage worker (store-worker.ts). */
import type { ArchiveFile } from './plan';

export type StoreRequest =
  | {
      id: number;
      op: 'download';
      url: string;
      /** When the file comes in pieces: their addresses, joined in this order (`url` is then unused). */
      urls?: string[];
      /** 'zip': refuse anything that isn't a zip archive (a web page sent instead of a missing file). */
      expect?: 'zip';
      /** Where to keep it in private storage (OPFS), from the root. */
      path: string[];
      /** Expected size in bytes, for progress (and checked when `sha256` is given). */
      size?: number;
      /** Expected SHA-256 (hex). The file is removed again if it doesn't match. */
      sha256?: string;
    }
  | {
      id: number;
      op: 'build-game';
      gameId: string;
      files: ArchiveFile[];
      path: string[];
      /** Written next to the archive once it is complete, with the archive's size added as "size". */
      infoPath: string[];
      info: Record<string, unknown>;
    }
  /** Writes a small text file (a note that something else is complete). */
  | { id: number; op: 'write'; path: string[]; text: string }
  | { id: number; op: 'remove'; path: string[] };

export type StoreResponse =
  | { id: number; type: 'progress'; done: number; total: number }
  | { id: number; type: 'done'; size: number }
  | { id: number; type: 'error'; message: string; status?: number; quota?: boolean };
