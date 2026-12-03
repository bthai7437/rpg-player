/** Messages between the app page and the import worker. */
import type { RtpKind } from '../shared/rtp';
import type { Engine } from '../shared/types';

/**
 * Folder, next to a game's own files, that holds what a game backup adds:
 * its saves and settings (see app/game-backup.ts). It never becomes part of the game.
 */
export const GAME_BACKUP_DIR = '_rpg-player-backup';

export interface ImportRequest {
  type: 'start';
  file: File;
  gameId: string;
  /** The archive is an RTP (Settings), not a game. */
  rtp?: boolean;
}

/** reading: the archive's list of files; unpacking: 7-Zip at work (rar, 7z…); copying: files into storage. */
export type ImportPhase = 'reading' | 'unpacking' | 'copying' | 'finishing';

export type PcSave =
  | {
      kind: 'mv' | 'mz';
      /** File name in lower case, e.g. "file1.rpgsave". */
      name: string;
      /** File contents as text (both MV and MZ saves are text). */
      text: string;
    }
  | {
      kind: 'rm2k';
      /** File name as EasyRPG writes it, e.g. "Save01.lsd". */
      name: string;
      /** File contents (2000/2003 saves are binary). */
      bytes: Uint8Array;
    }
  | {
      kind: 'xp' | 'vx' | 'vxace';
      /** File name as the game writes it, e.g. "Save1.rxdata" or "Save01.rvdata2". */
      name: string;
      /** File contents (binary). */
      bytes: Uint8Array;
    };

export interface SystemInfo {
  gameTitle?: string;
  title1Name?: string;
  title2Name?: string;
  hasEncryptedImages?: boolean;
  hasEncryptedAudio?: boolean;
  encryptionKey?: string;
  mzGameId?: number;
}

export interface ImportResult {
  engine: Engine;
  engineVersion?: string;
  title: string;
  entry: string;
  fileCount: number;
  sizeBytes: number;
  system: SystemInfo;
  pcSaves: PcSave[];
  warnings: string[];
  nameEncoding: string;
  /** Set when an RTP was imported (see shared/rtp.ts). */
  rtp?: RtpKind;
  /** Files from the archive's GAME_BACKUP_DIR (paths inside it), when it is a backup made by the app. */
  backup?: Record<string, Uint8Array>;
}

export type ImportErrorCode =
  | 'not-zip'
  | 'not-archive'
  | 'is-rar'
  | 'is-7z'
  | 'multi-volume'
  | 'damaged'
  | 'encrypted'
  | 'unsupported-method'
  | 'crc'
  | 'unsupported-engine'
  | 'no-game'
  | 'nested-archive'
  | 'exe-only'
  | 'no-entry'
  | 'storage-full'
  | 'no-opfs'
  | 'failed';

export type ImportMessage =
  | { type: 'progress'; phase: ImportPhase; done: number; total: number; file?: string }
  | { type: 'done'; result: ImportResult }
  | { type: 'error'; code: ImportErrorCode; message: string; engine?: Engine; detail?: string };
