/**
 * What an XP/VX/VX Ace game needs in private storage before it starts: the
 * engine and the RTPs (fetched from RPG Player on the PC the first time) and
 * the game's files packed into one archive. Used by the game page (page.ts)
 * and right after a game is added (prepare.ts), one page at a time.
 */
import { GameFileReader } from '../../shared/opfs';
import type { GameManifest, GameRecord } from '../../shared/types';
import { CORE_FILES, CORE_VERSION, coreFileUrls } from './core-files';
import { canonicalRtpName, isSafeRtpName, readGameIni, rtpLabel, type RgssGameIni } from './game-ini';
import { ARCHIVE_VERSION, OPFS, planGameArchive, type ArchiveFile } from './plan';
import { StoreError, StoreWorker, storedFile, storedFolders, storedJson } from './store';

/** An error with a message for the player (the problem, then what to do). */
export class PageError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
    /** The game can't start until RPG Player on the PC answers once. */
    readonly needsPc = false,
  ) {
    super(message);
  }
}

/** Shows a step that takes a while; `fromPc` when it fetches from the PC. */
export type TaskFn = (label: string, total?: number, fromPc?: boolean) => { update(done: number, total?: number): void; end(): void };

export interface Rtp {
  name: string;
  fileName: string;
  file: File;
}

export interface GameFiles {
  core: { js: File; wasm: File };
  archive: File;
  ini: RgssGameIni;
  rtps: Rtp[];
  /** For the player: RTPs that could not be had. */
  warnings: string[];
}

/** Everything the game needs, in private storage. */
export function gatherGameFiles(game: GameRecord, manifest: GameManifest, task: TaskFn): Promise<GameFiles> {
  return oneAtATime(async () => {
    const files = planGameArchive(manifest.paths, manifest.sizes);
    const store = new StoreWorker();
    const warnings: string[] = [];
    try {
      const [core, archive, [ini, rtps]] = await Promise.all([
        ensureCore(store, task),
        ensureGameArchive(store, game, files, task),
        readIni(game, files).then(async (gameIni) => {
          const found: Rtp[] = [];
          const names = [...new Set(gameIni.rtps.map(canonicalRtpName))];
          for (const name of names) {
            if (!isSafeRtpName(name)) {
              warnings.push(`This game asks for an RTP named "${name}", which can't be fetched.`);
              continue;
            }
            const rtp = await ensureRtp(store, name, task);
            if (rtp) found.push(rtp);
            else warnings.push(`This game needs the ${rtpLabel(name)}, which hasn't been added (Settings, RTPs). Some pictures or sounds may be missing.`);
          }
          return [gameIni, found] as const;
        }),
      ]);
      return { core, archive, ini, rtps, warnings };
    } finally {
      store.close();
    }
  });
}

/** One page at a time fills private storage: the app may still be getting a game ready when it starts. */
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (navigator as { locks?: LockManager }).locks;
  return typeof locks?.request === 'function' ? (locks.request('rgss-files', fn) as Promise<T>) : fn();
}

/** For a first start, when nothing answered while downloading something the game needs (the engine, an RTP). */
function needsPcOnce(what: string): PageError {
  return new PageError(
    `To start the first time, this game needs to download ${what}, and the download didn't get an answer.`,
    'Check that this device is online (or, at home, that RPG Player is running on the PC), then try again. After that, it plays offline.',
    true,
  );
}

/** The engine's files, from private storage, fetching them from the PC the first time. */
async function ensureCore(store: StoreWorker, task: TaskFn): Promise<{ js: File; wasm: File }> {
  const dir = [...OPFS.coreDir, CORE_VERSION];
  const note = [...dir, 'core.json'];
  // Checked against the built-in checksums on every start, not only after the
  // download: games share this storage, so a game could have swapped the files.
  // The copies checked are the ones handed to the engine, so a swap after the
  // check changes nothing.
  const read = async () => {
    if (!(await storedJson(note))) return null;
    const [js, wasm] = await Promise.all([storedFile([...dir, CORE_FILES.js.name]), storedFile([...dir, CORE_FILES.wasm.name])]);
    if (js?.size !== CORE_FILES.js.size || wasm?.size !== CORE_FILES.wasm.size) return null;
    const [jsBytes, wasmBytes] = await Promise.all([js.arrayBuffer(), wasm.arrayBuffer()]);
    const [jsSum, wasmSum] = await Promise.all([sha256Hex(jsBytes), sha256Hex(wasmBytes)]);
    if (jsSum !== CORE_FILES.js.sha256 || wasmSum !== CORE_FILES.wasm.sha256) return null;
    return {
      js: new File([jsBytes], CORE_FILES.js.name, { type: 'text/javascript' }),
      wasm: new File([wasmBytes], CORE_FILES.wasm.name, { type: 'application/wasm' }),
    };
  };
  const have = await read();
  if (have) return have;
  // Everything stored goes, this version's folder too: it is missing, incomplete or was changed.
  for (const old of await storedFolders(OPFS.coreDir)) {
    await store.run({ op: 'remove', path: [...OPFS.coreDir, old] });
  }
  const t = task('Downloading the game engine (first time only)', CORE_FILES.js.size + CORE_FILES.wasm.size, true);
  try {
    let before = 0;
    for (const f of [CORE_FILES.js, CORE_FILES.wasm]) {
      const urls = coreFileUrls(f);
      await store.run(
        { op: 'download', url: urls[0], urls, path: [...dir, f.name], size: f.size, sha256: f.sha256 },
        (done) => t.update(before + done),
      );
      before += f.size;
    }
    await store.run({ op: 'write', path: note, text: JSON.stringify({ version: CORE_VERSION, at: Date.now() }) });
  } catch (e) {
    if (e instanceof StoreError && e.status === 0) throw needsPcOnce('the game engine');
    if (e instanceof StoreError && e.status) {
      throw new PageError(`The game engine could not be downloaded (error ${e.status}).`, 'Try again later. At home, update RPG Player on the PC (run "npm run build" there) and restart its server.');
    }
    throw e;
  } finally {
    t.end();
  }
  const got = await read();
  if (!got) throw new PageError('The game engine could not be kept on this device.');
  return got;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...sum].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface ArchiveInfo {
  v: number;
  addedAt: number;
  files: number;
  bytes: number;
  size?: number;
}

/** The game's files packed into one archive (built once, kept next to the game's files). */
async function ensureGameArchive(store: StoreWorker, game: GameRecord, files: ArchiveFile[], task: TaskFn): Promise<File> {
  const want: ArchiveInfo = { v: ARCHIVE_VERSION, addedAt: game.addedAt, files: files.length, bytes: files.reduce((s, f) => s + f.size, 0) };
  const info = await storedJson<ArchiveInfo>(OPFS.gameArchiveInfo(game.id));
  if (info && info.v === want.v && info.addedAt === want.addedAt && info.files === want.files && info.bytes === want.bytes) {
    const file = await storedFile(OPFS.gameArchive(game.id));
    if (file && file.size === info.size) return file;
  }
  const t = task("Preparing the game's files (first time only)", want.bytes);
  try {
    await store.run(
      { op: 'build-game', gameId: game.id, files, path: OPFS.gameArchive(game.id), infoPath: OPFS.gameArchiveInfo(game.id), info: { ...want } },
      (done) => t.update(done),
    );
  } finally {
    t.end();
  }
  const file = await storedFile(OPFS.gameArchive(game.id));
  if (!file) throw new PageError("The game's files could not be prepared.");
  return file;
}

/** An RTP from private storage, fetching it from the PC the first time. Null if the PC doesn't have it. */
async function ensureRtp(store: StoreWorker, name: string, task: TaskFn): Promise<Rtp | null> {
  const fileName = `${name}.mkxpz`;
  const path = [...OPFS.rtpDir, fileName];
  const note = [...OPFS.rtpInfoDir, `${name}.json`];
  const info = await storedJson<{ size?: number; missing?: boolean }>(note);
  if (info?.size) {
    const file = await storedFile(path);
    if (file && file.size === info.size) return { name, fileName, file };
  }
  const t = task(`Downloading the ${rtpLabel(name)} (first time only)`, 0, true);
  try {
    await store.run({ op: 'remove', path: note });
    const size = await store.run({ op: 'download', url: `/rgss-rtp/${encodeURIComponent(name)}.mkxpz`, path, expect: 'zip' }, (done, total) => t.update(done, total));
    await store.run({ op: 'write', path: note, text: JSON.stringify({ size, at: Date.now() }) });
  } catch (e) {
    // Not on the PC: noted, so the game still starts (without it) when the PC isn't around.
    if (e instanceof StoreError && e.status === 404) {
      await store.run({ op: 'write', path: note, text: JSON.stringify({ missing: true, at: Date.now() }) });
      return null;
    }
    if (e instanceof StoreError && e.status === 0) {
      if (!info?.missing) throw needsPcOnce(`the ${rtpLabel(name)}`);
      await store.run({ op: 'write', path: note, text: JSON.stringify(info) });
      return null;
    }
    throw e;
  } finally {
    t.end();
  }
  const file = await storedFile(path);
  return file ? { name, fileName, file } : null;
}

async function readIni(game: GameRecord, files: ArchiveFile[]): Promise<RgssGameIni> {
  const entry = files.find((f) => f.name === 'Game.ini');
  if (!entry) return { rtps: [] };
  const file = await new GameFileReader(game.id).read(entry.index);
  return readGameIni(new Uint8Array(await file.arrayBuffer()));
}
