/**
 * Stops the browser's own zoom in a page that shows a game: double-tap to zoom
 * and pinch to zoom. Games handle touches themselves, so once an iPhone has
 * zoomed in, the game swallows the pinch that would zoom back out.
 *
 * `touch-action: none` should be enough, but on iPhones a double-tap still
 * zoomed in, so this also cancels what the browser would do with a quick
 * second tap, cancels iOS pinch gestures, and, in the top page, fixes the
 * page's scale. The app's own pinch zoom (src/app/pinch-zoom.ts) works on
 * touch events, which this leaves alone.
 *
 * Used by the app's game screen and inside each game's page. No imports, so
 * the game shims can bundle it.
 */

/** A second tap this soon (ms) and this near (px) to the first is a double-tap. */
const DOUBLE_TAP_MS = 400;
const DOUBLE_TAP_PX = 48;
/** A touch counts as a tap if it ends this soon (ms) without moving further (px). */
const TAP_MS = 350;
const TAP_PX = 12;

/** Returns a function that undoes it. */
export function blockNativeZoom(doc: Document): () => void {
  const win = doc.defaultView;
  if (!win) return () => {};

  // iOS sends gesture events for pinches; cancelling them stops the zoom.
  const cancel = (e: Event) => {
    if (e.cancelable) e.preventDefault();
  };

  // Double-tap: cancel the browser's action for the second of two quick taps
  // near each other. Games still get the touch events.
  let down = { time: 0, x: 0, y: 0 };
  let lastTap = { time: -Infinity, x: 0, y: 0 };
  const onStart = (e: Event) => {
    const t = (e as TouchEvent).touches;
    if (t.length === 1) down = { time: e.timeStamp, x: t[0].clientX, y: t[0].clientY };
  };
  const onEnd = (e: Event) => {
    const te = e as TouchEvent;
    if (te.touches.length || te.changedTouches.length !== 1) return;
    const t = te.changedTouches[0];
    const tap = e.timeStamp - down.time < TAP_MS && Math.hypot(t.clientX - down.x, t.clientY - down.y) < TAP_PX;
    if (!tap) return;
    if (e.timeStamp - lastTap.time < DOUBLE_TAP_MS && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < DOUBLE_TAP_PX) {
      cancel(e);
      lastTap = { time: -Infinity, x: 0, y: 0 };
      return;
    }
    lastTap = { time: e.timeStamp, x: t.clientX, y: t.clientY };
  };

  const active = { capture: true, passive: false } as const;
  win.addEventListener('gesturestart', cancel, active);
  win.addEventListener('gesturechange', cancel, active);
  win.addEventListener('touchstart', onStart, { capture: true, passive: true });
  win.addEventListener('touchend', onEnd, active);

  // The top page's scale. iPhones may ignore this in Safari, but it holds in
  // Home Screen apps, and setting it also undoes a zoom already made.
  const meta = win.parent === win ? doc.querySelector<HTMLMetaElement>('meta[name="viewport"]') : null;
  const before = meta?.content;
  if (meta && before !== undefined && !/maximum-scale/.test(before)) {
    meta.content = `${before}, maximum-scale=1, user-scalable=no`;
  }

  return () => {
    win.removeEventListener('gesturestart', cancel, active);
    win.removeEventListener('gesturechange', cancel, active);
    win.removeEventListener('touchstart', onStart, { capture: true });
    win.removeEventListener('touchend', onEnd, active);
    if (meta && before !== undefined) meta.content = before;
  };
}
