/** Hash-based navigation (#/, #/play/<id>, #/settings): works offline and from the home screen. */

export type ViewCleanup = (() => void) | void;
export type View = (root: HTMLElement, params: string[]) => ViewCleanup;

let routes: Array<[RegExp, View]> = [];
let root: HTMLElement;
let cleanup: (() => void) | null = null;

export function navigate(path: string, replace = false): void {
  if (replace) {
    location.replace(`${location.pathname}${location.search}#${path}`);
  } else {
    location.hash = path;
  }
}

export function currentPath(): string {
  return location.hash.replace(/^#/, '') || '/';
}

export function startRouter(el: HTMLElement, table: Array<[RegExp, View]>): void {
  root = el;
  routes = table;
  window.addEventListener('hashchange', render);
  render();
}

function render() {
  try {
    cleanup?.();
  } catch (e) {
    console.error(e);
  }
  cleanup = null;
  root.replaceChildren();
  const path = currentPath();
  for (const [re, view] of routes) {
    const m = re.exec(path);
    if (m) {
      cleanup = view(root, m.slice(1).map(decodeURIComponent)) || null;
      return;
    }
  }
  navigate('/', true);
}
