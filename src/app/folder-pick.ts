/** Picking an unzipped game folder, from the Add folder button or by dropping it on the page. */
import type { FolderFile, FolderSource, ImportSource } from '../import/protocol';
import { h, isIOS } from './dom';

type DirPicker = (o: object) => Promise<FileSystemDirectoryHandle>;
const dirPicker = (): DirPicker | undefined => (window as unknown as { showDirectoryPicker?: DirPicker }).showDirectoryPicker;

/** iPhone and iPad: the folder picker of a file input works from iOS 18.4. Newer versions still report 18_x. */
function iosFolderInput(): boolean {
  const m = /OS (\d+)_(\d+)/.exec(navigator.userAgent);
  if (!m) return !/iPhone|iPad|iPod/.test(navigator.userAgent); // iPad that reports as a Mac: recent iPadOS
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 18 || (major === 18 && minor >= 4);
}

/** Whether this browser can pick a whole folder. */
export function canAddFolder(): boolean {
  if (dirPicker()) return true;
  if (!('webkitdirectory' in HTMLInputElement.prototype)) return false;
  if (isIOS) return iosFolderInput();
  // Android browsers mostly ignore the folder option of a file input and pick a single file.
  return !/Android/i.test(navigator.userAgent);
}

/** Asks for a game folder. Null when the person closes the picker. Call it straight from a tap. */
export async function pickGameFolder(): Promise<FolderSource | null> {
  const pick = dirPicker();
  if (pick) {
    try {
      const dir = await pick.call(window, { id: 'rpg-player-add-folder', mode: 'read' });
      return { kind: 'folder', name: dir.name, dir };
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError') return null;
      throw e;
    }
  }
  const input = h('input', { type: 'file', class: 'hidden-input' }) as HTMLInputElement;
  input.webkitdirectory = true;
  document.body.append(input);
  try {
    const files = await new Promise<File[] | null>((resolve) => {
      input.addEventListener('change', () => resolve([...(input.files ?? [])]), { once: true });
      input.addEventListener('cancel', () => resolve(null), { once: true });
      input.click();
    });
    if (!files?.length) return null;
    return folderFromFiles(files);
  } finally {
    input.remove();
  }
}

/** Files from a folder picker: each knows its path, starting with the folder's name. */
export function folderFromFiles(files: File[]): FolderSource {
  const list: FolderFile[] = files.map((file) => ({ path: file.webkitRelativePath || file.name, file }));
  const first = list[0]?.path ?? '';
  const name = first.includes('/') ? first.slice(0, first.indexOf('/')) : 'Game';
  return { kind: 'folder', name, files: list };
}

/**
 * What was dropped on the page: files as they are, and each folder with all
 * the files in it. Must be called during the drop event; the rest runs after.
 */
export function droppedItems(data: DataTransfer | null): Promise<ImportSource[]> {
  if (!data) return Promise.resolve([]);
  const entries = [...data.items].filter((it) => it.kind === 'file').map((it) => it.webkitGetAsEntry?.() ?? null);
  if (!entries.some((e) => e?.isDirectory)) return Promise.resolve([...data.files]);
  const files = [...data.files];
  return Promise.all(
    entries.map(async (entry, i): Promise<ImportSource | null> => {
      if (entry?.isDirectory) return { kind: 'folder', name: entry.name, files: await walkEntry(entry as FileSystemDirectoryEntry, entry.name + '/') };
      return files[i] ?? null;
    }),
  ).then((list) => list.filter((x): x is ImportSource => !!x));
}

async function walkEntry(dir: FileSystemDirectoryEntry, prefix: string): Promise<FolderFile[]> {
  const out: FolderFile[] = [];
  const reader = dir.createReader();
  // readEntries gives a batch at a time (about 100 in Chrome) until it gives none.
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
    if (batch.length === 0) break;
    for (const e of batch) {
      if (e.isDirectory) out.push(...(await walkEntry(e as FileSystemDirectoryEntry, prefix + e.name + '/')));
      else out.push({ path: prefix + e.name, file: await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej)) });
    }
  }
  return out;
}
