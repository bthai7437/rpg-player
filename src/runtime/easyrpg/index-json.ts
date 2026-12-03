/**
 * The file index EasyRPG's web player reads before anything else
 * ("index.json", normally made by EasyRPG's gencache tool).
 *
 * RPG Maker 2000/2003 games name files without their extension ("CharSet/Hero"),
 * so instead of asking the server for every possible extension, the player
 * looks names up in this index. The app builds the same index from a game's
 * file list, following gencache 2:
 *  - top-level files keep their extension ("rpg_rt.ldb"), except ExFont;
 *  - files in folders lose it ("charset/hero" -> "Hero.png"), except .ini and .po;
 *  - names are lower-cased and NFKC-normalized, like the player does;
 *  - each folder records its real name in "_dirname".
 */

/** Lower case, then NFKC: what gencache and the player (liblcf) do to every name. */
export function indexKey(name: string): string {
  return name.toLowerCase().normalize('NFKC');
}

/** gencache's strip_ext: everything before the last dot. */
function stripExt(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? name : name.slice(0, dot);
}

const KEEP_EXTENSION = ['.ini', '.po'];

/**
 * Extensions in the order the player searches for them. When two files differ
 * only by extension ("Hero.png" and "Hero.bmp"), the index can hold just one,
 * so it keeps the one the desktop player would have picked.
 */
const SEARCH_ORDER = [
  '.bmp', '.png', '.xyz',
  '.opus', '.oga', '.ogg', '.wav', '.mid', '.midi', '.mp3', '.wma',
  '.fon', '.fnt', '.bdf', '.ttf', '.ttc', '.otf', '.woff2', '.woff',
  '.avi', '.mpg', '.txt', '.csv',
];

function rank(fileName: string): number {
  const dot = fileName.lastIndexOf('.');
  const i = dot === -1 ? -1 : SEARCH_ORDER.indexOf(fileName.slice(dot).toLowerCase());
  return i === -1 ? SEARCH_ORDER.length : i;
}

type Node = { [key: string]: string | Node };

function newNode(): Node {
  return Object.create(null) as Node;
}

/**
 * Builds the contents of index.json for a game whose files are `paths`
 * (relative to the game folder, "/" separators, original letter case).
 * `fallback` (an RTP's files) only fills in names the game doesn't have, in
 * any of their extensions, so the game's own files always win.
 */
export function buildIndexJson(paths: readonly string[], date: Date = new Date(), fallback: readonly string[] = []): string {
  const root = newNode();
  /** Names set by the game's own files, per folder (fallback files never replace them). */
  const own = new WeakMap<Node, Set<string>>();
  const all = fallback.length ? [...paths.map((p) => [p, false] as const), ...fallback.map((p) => [p, true] as const)] : paths.map((p) => [p, false] as const);
  for (const [path, isFallback] of all) {
    const parts = path.split('/').filter((p) => p !== '');
    if (parts.length === 0) continue;
    let node = root;
    let ok = true;
    for (const dir of parts.slice(0, -1)) {
      const key = indexKey(dir);
      if (key === '_dirname') {
        ok = false;
        break;
      }
      let child = node[key];
      if (typeof child !== 'object') {
        // A folder wins over a file that happens to have the same name.
        child = newNode();
        child._dirname = dir;
        node[key] = child;
      }
      node = child;
    }
    const name = parts[parts.length - 1];
    if (!ok || name === '_dirname') continue;

    let key = indexKey(name);
    if (node === root) {
      if (stripExt(key) === 'exfont') key = 'exfont';
    } else if (!KEEP_EXTENSION.some((ext) => key.endsWith(ext))) {
      key = stripExt(key);
    }
    if (key === '_dirname') continue;
    const existing = node[key];
    if (typeof existing === 'object') continue;
    if (isFallback && own.get(node)?.has(key)) continue;
    if (typeof existing === 'string' && rank(existing) <= rank(name)) continue;
    node[key] = name;
    if (!isFallback) {
      let set = own.get(node);
      if (!set) own.set(node, (set = new Set()));
      set.add(key);
    }
  }

  const day = date.toISOString().slice(0, 10);
  return JSON.stringify({ metadata: { version: 2, date: day }, cache: root });
}
