/**
 * Hides game controllers from a page's own scripts, so only the app reads
 * them (src/app/gamepad.ts) and the player's button choices apply. MV and MZ,
 * EasyRPG and RetroArch would otherwise each read the controller themselves
 * too, with their own fixed buttons, and every press would count twice.
 * Returns a reader of the real controllers. No imports, so every game page can share it.
 */
export function hideGamepads(win: Window): () => ReadonlyArray<Gamepad | null> {
  const proto = (win as unknown as { Navigator: typeof Navigator }).Navigator?.prototype;
  const real = proto?.getGamepads;
  const nav = win.navigator;
  if (!proto || typeof real !== 'function') return () => [];
  const none = function (this: Navigator) {
    return [] as Gamepad[];
  };
  try {
    Object.defineProperty(proto, 'getGamepads', { configurable: true, writable: true, value: none });
  } catch {
    // locked; the per-object one below still covers navigator.getGamepads()
  }
  try {
    Object.defineProperty(nav, 'getGamepads', { configurable: true, writable: true, value: none });
  } catch {
    // fine
  }
  for (const type of ['gamepadconnected', 'gamepaddisconnected']) {
    win.addEventListener(type, (e) => e.stopImmediatePropagation(), true);
  }
  return () => {
    try {
      return real.call(nav);
    } catch {
      return [];
    }
  };
}
