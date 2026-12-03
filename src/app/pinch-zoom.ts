/**
 * Pinch to zoom the game picture: an option in the game menu, off at first.
 *
 * The browser's own zoom is blocked while playing (src/runtime/zoom-guard.ts):
 * it would magnify the whole app, touch controls included, and games swallow
 * the pinch that would undo it. Instead, two fingers on the game scale and
 * move just the game's element (its frame, or its canvas), cut to its usual
 * box. One finger and taps still go to the game, and a double-tap does nothing.
 *
 * Games must not see the pinch: MV and MZ take two fingers as Cancel. So
 * while this is on, a first touch on the game is held back for a moment
 * (HOLD_MS) to see whether a second finger follows, then handed to the game
 * as it was. Two fingers that tap without moving are handed over too.
 *
 * Two fingers tapping the game can also open the app's game menu (twoFingerTap).
 * Then first touches are held back the same way even with zoom off, and such a
 * tap goes to the menu instead of the game. Touch controls are never counted:
 * they sit outside the game (isGame says which touches are on it).
 */

/** How long (ms) a first touch waits for a second finger before going to the game. */
const HOLD_MS = 120;
/** The same, when only a two-finger tap is watched for (zoom off): taps reach the game sooner. */
const HOLD_TAP_MS = 90;
/** The longest (ms) two fingers may rest for a two-finger tap. */
const TAP_MS = 500;
/** How far (px) a finger may drift before a held touch is a drag, or two fingers a pinch. */
const SLOP = 12;
export const MAX_ZOOM = 4;
/** A pinch that ends below this is put back to the usual size. */
const SNAP = 1.05;

/** A zoom: the scale, then the shift (px) from the picture's usual spot. */
export interface Zoom {
  scale: number;
  x: number;
  y: number;
}
/** Two fingers: how far apart, and their midpoint from the picture's usual top left corner. */
export interface Fingers {
  d: number;
  mx: number;
  my: number;
}
export interface Size {
  width: number;
  height: number;
}

export const NO_ZOOM: Zoom = { scale: 1, x: 0, y: 0 };

/** Keeps the zoomed picture over its whole usual box, with no gap at any edge. */
export function clampZoom(z: Zoom, box: Size, max = MAX_ZOOM): Zoom {
  const scale = Math.min(max, Math.max(1, z.scale));
  const fit = (v: number, size: number) => Math.min(0, Math.max(size * (1 - scale), v));
  return { scale, x: fit(z.x, box.width), y: fit(z.y, box.height) };
}

/**
 * Where a pinch puts the picture: scaled by how far the fingers spread, with
 * the spot that was under their midpoint kept under it.
 */
export function pinchZoom(start: Zoom, from: Fingers, to: Fingers, box: Size, max = MAX_ZOOM): Zoom {
  // The spot of the unzoomed picture under the fingers when the pinch began.
  const qx = (from.mx - start.x) / start.scale;
  const qy = (from.my - start.y) / start.scale;
  const scale = Math.min(max, Math.max(1, (start.scale * to.d) / Math.max(1, from.d)));
  return clampZoom({ scale, x: to.mx - scale * qx, y: to.my - scale * qy }, box, max);
}

/** How much of the zoomed element to cut off each side (in its own px), so it shows only over its usual box. */
export function clipInsets(z: Zoom, box: Size): { top: number; right: number; bottom: number; left: number } {
  const cut = (v: number) => Math.max(0, v / z.scale);
  return {
    top: cut(-z.y),
    right: cut(box.width * (z.scale - 1) + z.x),
    bottom: cut(box.height * (z.scale - 1) + z.y),
    left: cut(-z.x),
  };
}

export interface PinchZoom {
  /** Pinching zooms only while this is on. Turning it off puts the picture back. */
  enabled: boolean;
  /** Called on a two-finger tap on the game (which the game then doesn't see). Null: the game gets it. */
  twoFingerTap: (() => void) | null;
  /** True while the picture is zoomed in. */
  readonly zoomed: boolean;
  /** Back to the usual size. */
  reset(): void;
  /**
   * Watches the touches in a game's window: the frame's own window, or this
   * page when the game is a canvas in it. `isGame` says which touches are on
   * the game (by default, all but buttons, links and fields). Watch again
   * after the frame loads a new page. Returns a function that stops watching.
   */
  watch(win: Window, isGame?: (target: EventTarget | null) => boolean): () => void;
  /** Stops following the screen size, and puts the picture back. */
  dispose(): void;
}

const notAControl = (target: EventTarget | null): boolean => {
  const el = target as Element | null;
  return !el || typeof el.closest !== 'function' || !el.closest('#rpgp-start, button, a[href], input, select, textarea');
};

/** `target` is the element to zoom: the game's frame, or its canvas. */
export function createPinchZoom(target: HTMLElement): PinchZoom {
  let zoom = NO_ZOOM;
  let enabled = false;
  let twoFingerTap: (() => void) | null = null;
  /** Whether touches on the game are watched at all. */
  const active = () => enabled || !!twoFingerTap;
  const size = (): Size => ({ width: target.offsetWidth, height: target.offsetHeight });

  const show = () => {
    const s = target.style;
    if (zoom.scale <= 1) {
      zoom = NO_ZOOM;
      s.transform = s.transformOrigin = s.clipPath = '';
      return;
    }
    const c = clipInsets(zoom, size());
    s.transformOrigin = '0 0';
    s.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`;
    s.clipPath = `inset(${c.top}px ${c.right}px ${c.bottom}px ${c.left}px)`;
  };
  const reset = () => {
    zoom = NO_ZOOM;
    show();
  };
  const host = target.ownerDocument.defaultView ?? window;
  const onResize = () => {
    if (zoom.scale <= 1) return;
    zoom = clampZoom(zoom, size());
    show();
  };
  host.addEventListener('resize', onResize);

  const watch = (win: Window, isGame = notAControl): (() => void) => {
    const inFrame = (target as HTMLIFrameElement).contentWindow === win;
    /** A touch's place on the screen. In the frame, touches come in the game's own (unzoomed) px. */
    const onScreen = (t: Touch) => {
      if (!inFrame) return { x: t.clientX, y: t.clientY };
      const r = target.getBoundingClientRect();
      return { x: r.left + t.clientX * zoom.scale, y: r.top + t.clientY * zoom.scale };
    };

    // idle: no finger on the game. wait: one finger, held back. pass: the game has the
    // touches. two: two fingers, held back. pinch: zooming. drop: ignoring the rest.
    let mode: 'idle' | 'wait' | 'pass' | 'two' | 'pinch' | 'drop' = 'idle';
    let held: Event[] = [];
    /** A two-finger tap whose last finger is still down. */
    let lateTap = false;
    let timer = 0;
    let first = { id: 0, x: 0, y: 0 };
    let pinch: { a: number; b: number; start: Zoom; from: Fingers; left: number; top: number; at: number } | null = null;

    const onGame = (list: TouchList) => Array.from(list).filter((t) => isGame(t.target));
    const swallow = (e: Event) => {
      e.stopImmediatePropagation();
      if (e.cancelable) e.preventDefault();
    };
    /** Gives the held touches to the game, in order. */
    const handOver = () => {
      clearTimeout(timer);
      const list = held;
      held = [];
      for (const e of list) e.target?.dispatchEvent(e);
    };
    const fingers = (down: Touch[]): Fingers | null => {
      const a = pinch && down.find((t) => t.identifier === pinch!.a);
      const b = pinch && down.find((t) => t.identifier === pinch!.b);
      if (!pinch || !a || !b) return null;
      const p = onScreen(a);
      const q = onScreen(b);
      return { d: Math.hypot(p.x - q.x, p.y - q.y), mx: (p.x + q.x) / 2 - pinch.left, my: (p.y + q.y) / 2 - pinch.top };
    };
    const startPinch = (down: Touch[]) => {
      clearTimeout(timer);
      const r = target.getBoundingClientRect();
      pinch = { a: down[0].identifier, b: down[1].identifier, start: zoom, from: { d: 0, mx: 0, my: 0 }, left: r.left - zoom.x, top: r.top - zoom.y, at: performance.now() };
      pinch.from = fingers(down) ?? pinch.from;
      mode = 'two';
    };

    const onTouch = (ev: Event) => {
      // Touches handed over (and any a page makes up itself) go straight to the game.
      if (!ev.isTrusted || (!active() && mode === 'idle')) return;
      const e = ev as TouchEvent;
      const changed = onGame(e.changedTouches);
      if (!changed.length) return;
      const down = onGame(e.touches);
      const lifted = e.type === 'touchend' || e.type === 'touchcancel';
      switch (mode) {
        case 'idle':
          if (e.type !== 'touchstart') return;
          held = [e];
          swallow(e);
          if (down.length >= 2) {
            startPinch(down);
            return;
          }
          {
            const p = onScreen(changed[0]);
            first = { id: changed[0].identifier, x: p.x, y: p.y };
          }
          mode = 'wait';
          timer = window.setTimeout(() => {
            mode = 'pass';
            handOver();
          }, enabled ? HOLD_MS : HOLD_TAP_MS);
          return;
        case 'wait': {
          if (e.type === 'touchstart') {
            held.push(e);
            swallow(e);
            if (down.length >= 2) startPinch(down);
            return;
          }
          if (e.type === 'touchmove') {
            const t = changed.find((c) => c.identifier === first.id);
            const p = t ? onScreen(t) : null;
            if (p && Math.hypot(p.x - first.x, p.y - first.y) > SLOP) {
              // A drag: the game gets the start, then this move.
              mode = 'pass';
              handOver();
            } else {
              swallow(e);
            }
            return;
          }
          // Lifted before the wait was over: a tap.
          mode = down.length ? 'pass' : 'idle';
          handOver();
          return;
        }
        case 'pass':
          if (lifted && !down.length) mode = 'idle';
          return;
        case 'two': {
          if (e.type === 'touchstart') {
            held.push(e);
            swallow(e);
            return;
          }
          if (e.type === 'touchmove') {
            swallow(e);
            const now = fingers(down);
            if (now && pinch && (Math.abs(now.d - pinch.from.d) > SLOP || Math.hypot(now.mx - pinch.from.mx, now.my - pinch.from.my) > SLOP)) {
              if (!enabled) {
                // Not a tap, and zoom is off: the game gets the fingers, as before.
                pinch = null;
                mode = 'pass';
                handOver();
                return;
              }
              mode = 'pinch';
              held = [];
              zoom = pinchZoom(pinch.start, pinch.from, now, size());
              show();
            }
            return;
          }
          // Two fingers that tapped without moving: the game menu, if it wants them;
          // else the game gets them (MV and MZ use it for Cancel).
          if (twoFingerTap && pinch && performance.now() - pinch.at <= TAP_MS) {
            pinch = null;
            clearTimeout(timer);
            held = [];
            mode = down.length ? 'drop' : 'idle';
            if (!down.length) twoFingerTap();
            else lateTap = true;
            return;
          }
          pinch = null;
          mode = down.length ? 'pass' : 'idle';
          handOver();
          return;
        }
        case 'pinch': {
          swallow(e);
          const now = fingers(down);
          if (now) {
            if (e.type === 'touchmove' && pinch) {
              zoom = pinchZoom(pinch.start, pinch.from, now, size());
              show();
            }
            return;
          }
          // One of the two fingers lifted: the pinch is over.
          pinch = null;
          if (zoom.scale < SNAP) reset();
          mode = down.length ? 'drop' : 'idle';
          return;
        }
        case 'drop':
          swallow(e);
          if (lifted && !down.length) {
            mode = 'idle';
            // The second finger of a two-finger tap came up: now open the menu.
            if (lateTap) {
              lateTap = false;
              twoFingerTap?.();
            }
          }
          return;
      }
    };

    // Games read touches from touch events. The pointer events of a second finger
    // would still tell MV to Cancel, so they are kept from the game, and so are all
    // of them during a pinch.
    const onPointer = (ev: Event) => {
      const e = ev as PointerEvent;
      if (e.pointerType !== 'touch' || mode === 'pass' || (!active() && mode === 'idle') || !isGame(e.target)) return;
      if (!e.isPrimary || mode === 'two' || mode === 'pinch' || mode === 'drop') e.stopImmediatePropagation();
    };

    const opts = { capture: true, passive: false } as const;
    const touchTypes = ['touchstart', 'touchmove', 'touchend', 'touchcancel'];
    const pointerTypes = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'];
    for (const t of touchTypes) win.addEventListener(t, onTouch, opts);
    for (const t of pointerTypes) win.addEventListener(t, onPointer, opts);
    return () => {
      clearTimeout(timer);
      held = [];
      for (const t of touchTypes) win.removeEventListener(t, onTouch, opts);
      for (const t of pointerTypes) win.removeEventListener(t, onPointer, opts);
    };
  };

  return {
    get enabled() {
      return enabled;
    },
    set enabled(on: boolean) {
      enabled = on;
      if (!on) reset();
    },
    get twoFingerTap() {
      return twoFingerTap;
    },
    set twoFingerTap(fn: (() => void) | null) {
      twoFingerTap = fn;
    },
    get zoomed() {
      return zoom.scale > 1;
    },
    reset,
    watch,
    dispose: () => {
      host.removeEventListener('resize', onResize);
      reset();
    },
  };
}
