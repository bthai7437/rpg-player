/**
 * The parts of Nostalgist.js 0.23.0 that RPG Player uses (the package's own
 * declarations are much larger). See README.md.
 */

/** Emscripten's file system as this mkxp-z build exposes it (WasmFS). */
export interface EmscriptenFS {
  mkdirTree(path: string, mode?: number): void;
  createPath(parent: string, path: string, canRead?: boolean, canWrite?: boolean): string;
  createDataFile(parent: string, name: string | null, data: Uint8Array, canRead?: boolean, canWrite?: boolean, canOwn?: boolean): void;
  writeFile(path: string, data: Uint8Array | string): void;
  readFile(path: string, opts?: { encoding?: 'binary' }): Uint8Array;
  readdir(path: string): string[];
  stat(path: string): { size: number; mtime: number; mode: number };
  findObject(path: string): { isFolder: boolean } | null;
  rename(oldPath: string, newPath: string): void;
  chmod(path: string, mode: number): void;
  unlink(path: string): void;
}

export interface EmscriptenModule {
  FS: EmscriptenFS;
  ENV: Record<string, string>;
  arguments?: string[];
  [key: string]: unknown;
}

/** What the core's script hands back once loaded. */
export interface EmscriptenRuntime {
  /** The module whose "arguments" start() passes to RetroArch. */
  Module: EmscriptenModule;
  /** The page events the core listens to (keyboard ones included). */
  JSEvents: { eventHandlers: Array<{ eventTypeString: string; eventListenerFunc: (event: unknown) => void }> };
}

export type NostalgistFileContent = Blob | ArrayBuffer | Uint8Array | string;

export interface NostalgistLogEntry {
  level?: string;
  message: string;
  source?: string;
}

export interface NostalgistOptions {
  core: { name: string; js: NostalgistFileContent; wasm: NostalgistFileContent };
  element: HTMLCanvasElement;
  style?: Partial<CSSStyleDeclaration>;
  size?: 'auto' | { width: number; height: number };
  respondToGlobalEvents?: boolean;
  retroarchConfig?: Record<string, string | number | boolean>;
  retroarchCoreConfig?: Record<string, string>;
  emscriptenModule?: {
    preRun?: Array<(module: EmscriptenModule) => void>;
    arguments?: string[];
    [key: string]: unknown;
  };
  onLog?: (entry: NostalgistLogEntry) => void;
  signal?: AbortSignal;
  cache?: boolean;
}

export declare class Nostalgist {
  /** Loads the core and sets up its files, without starting the game. */
  static prepare(options: NostalgistOptions): Promise<Nostalgist>;
  /** Starts a prepared emulator. */
  start(): Promise<void>;
  exit(options?: { removeCanvas?: boolean }): void;
  pause(): void;
  resume(): void;
  restart(): void;
  resize(size: { width: number; height: number }): void;
  /** Holds or releases a RetroPad button ("a", "b", "up", "start"...), through its keyboard key. */
  pressDown(button: string): void;
  pressUp(button: string): void;
  getStatus(): 'initial' | 'paused' | 'running' | 'terminated';
  getEmscripten(): EmscriptenRuntime;
  getEmscriptenModule(): EmscriptenModule;
  getEmscriptenFS(): EmscriptenFS;
  getCanvas(): HTMLCanvasElement;
}
