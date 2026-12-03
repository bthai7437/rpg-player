/**
 * On-screen controls drawn over the game: a D-pad plus OK, Cancel, Menu and
 * Dash. They send the same keys a keyboard would. MV and MZ games also accept
 * taps directly, so these start hidden for them.
 *
 * Each control has its own spot, which the player can change in "Adjust
 * touch controls": drag to move, a slider for size, another for how solid
 * they look. Spots are kept separately for portrait and landscape, measured
 * from the nearest edges of the screen, so they stay put when the browser's
 * toolbars come and go.
 */
import type { ShimApi } from '../runtime/mvmz';
import { h } from './dom';
import {
  CONTROL_IDS,
  MAX_SCALE,
  MIN_OPACITY,
  MIN_SCALE,
  centreOf,
  clampCentre,
  cleanLayout,
  defaultLayout,
  placeAt,
  type ControlId,
  type Insets,
  type Orientation,
  type Place,
  type TouchLayout,
} from './touch-layout';

export type { TouchLayout } from './touch-layout';

type Button = Parameters<ShimApi['press']>[0];
type Dir = 'up' | 'down' | 'left' | 'right';

export interface TouchControlsOptions {
  layout?: TouchLayout | null;
  /** Called with the new layout when the player taps Done after adjusting. */
  onSave?: (layout: TouchLayout) => void;
}

const LABELS: Record<ControlId, string> = { pad: 'Direction pad', a: 'A button', b: 'B button', menu: 'Menu button', dash: 'Dash button' };
const copy = (l: TouchLayout): TouchLayout => JSON.parse(JSON.stringify(l)) as TouchLayout;

interface Controller {
  edit(): void;
  dispose(): void;
}
const controllers = new WeakMap<HTMLElement, Controller>();

/** Opens "Adjust touch controls" for controls made by createTouchControls (they must be on the page). */
export function editTouchControls(el: HTMLElement): void {
  controllers.get(el)?.edit();
}

/** Stops the controls from following screen size changes; call when removing them. */
export function disposeTouchControls(el: HTMLElement): void {
  controllers.get(el)?.dispose();
}

export function createTouchControls(api: () => ShimApi | undefined, options: TouchControlsOptions = {}): HTMLElement {
  const press = (b: Button, down: boolean) => api()?.press(b, down);
  const state = cleanLayout(options.layout);

  // ---- D-pad: one round pad, direction from the finger's angle (8-way) ----
  const pad = h('div', { class: 'tc-control tc-pad', 'aria-label': 'Direction pad' },
    h('span', { class: 'tc-arrow up' }), h('span', { class: 'tc-arrow down' }),
    h('span', { class: 'tc-arrow left' }), h('span', { class: 'tc-arrow right' }),
  );
  const held = new Set<Dir>();
  const setDirs = (dirs: Dir[]) => {
    for (const d of [...held]) if (!dirs.includes(d)) { held.delete(d); press(d, false); pad.classList.remove(`on-${d}`); }
    for (const d of dirs) if (!held.has(d)) { held.add(d); press(d, true); pad.classList.add(`on-${d}`); }
  };
  let padPointer: number | null = null;
  const fromEvent = (e: PointerEvent) => {
    const r = pad.getBoundingClientRect();
    const x = e.clientX - (r.left + r.width / 2);
    const y = e.clientY - (r.top + r.height / 2);
    if (Math.hypot(x, y) < r.width * 0.14) return setDirs([]);
    const a = (Math.atan2(y, x) * 180) / Math.PI; // 0 = right, 90 = down
    const dirs: Dir[] = [];
    if (a > -67.5 && a < 67.5) dirs.push('right');
    if (a > 112.5 || a < -112.5) dirs.push('left');
    if (a > 22.5 && a < 157.5) dirs.push('down');
    if (a < -22.5 && a > -157.5) dirs.push('up');
    setDirs(dirs);
  };
  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    padPointer = e.pointerId;
    pad.setPointerCapture(e.pointerId);
    fromEvent(e);
  });
  pad.addEventListener('pointermove', (e) => {
    if (e.pointerId === padPointer) fromEvent(e);
  });
  const padUp = (e: PointerEvent) => {
    if (e.pointerId !== padPointer) return;
    padPointer = null;
    setDirs([]);
  };
  pad.addEventListener('pointerup', padUp);
  pad.addEventListener('pointercancel', padUp);

  // ---- Buttons ----
  const releases: Array<() => void> = [];
  const button = (b: Button, label: string, cls: string) => {
    const el = h('button', { class: `tc-control tc-btn ${cls}`, 'aria-label': label }, label);
    let pid: number | null = null;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      pid = e.pointerId;
      el.setPointerCapture(e.pointerId);
      el.classList.add('on');
      press(b, true);
    });
    const release = () => {
      if (pid === null) return;
      pid = null;
      el.classList.remove('on');
      press(b, false);
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId === pid) release();
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    releases.push(release);
    return el;
  };

  const els: Record<ControlId, HTMLElement> = {
    pad,
    b: button('cancel', 'B', 'b'),
    a: button('ok', 'A', 'a'),
    menu: button('menu', 'Menu', 'small'),
    dash: button('dash', 'Dash', 'small'),
  };
  const root = h('div', { class: 'touch-controls' }, ...CONTROL_IDS.map((id) => els[id]));
  root.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---- Placing the controls ----
  let insets: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
  const centres = {} as Record<ControlId, { x: number; y: number }>;
  const size = () => ({ w: root.clientWidth, h: root.clientHeight });
  const orientation = (): Orientation => (root.clientWidth > root.clientHeight ? 'landscape' : 'portrait');
  /** The edges the phone keeps for itself (notch, home bar): styles.css pads the controls' box by them. */
  const readInsets = () => {
    const cs = getComputedStyle(root);
    insets = { top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0, bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0 };
  };
  const placeOf = (o: Orientation, id: ControlId): Place => state[o]?.[id] ?? defaultLayout(o, insets)[id];
  const halfSize = (id: ControlId, scale: number) => ({ w: (els[id].offsetWidth * scale) / 2, h: (els[id].offsetHeight * scale) / 2 });

  const apply = () => {
    const { w, h: ht } = size();
    if (!w || !ht) return;
    readInsets();
    const o = orientation();
    root.style.opacity = String(state.opacity);
    for (const id of CONTROL_IDS) {
      const p = placeOf(o, id);
      const half = halfSize(id, p.scale);
      const want = centreOf(p, w, ht);
      const c = clampCentre(want.x, want.y, half.w, half.h, w, ht);
      centres[id] = c;
      const el = els[id];
      el.style.left = `${c.x}px`;
      el.style.top = `${c.y}px`;
      el.style.transform = `translate(-50%, -50%) scale(${p.scale})`;
    }
  };
  /** Stores a control's spot where it is now drawn, with a new size if given. */
  const setPlace = (id: ControlId, x: number, y: number, scale: number) => {
    const { w, h: ht } = size();
    const o = orientation();
    const half = halfSize(id, scale);
    const c = clampCentre(x, y, half.w, half.h, w, ht);
    state[o] = { ...state[o], [id]: placeAt(c.x, c.y, w, ht, scale) };
  };

  // ---- Adjusting ----
  let editor: { layer: HTMLElement; sync(): void } | null = null;

  const edit = () => {
    const stage = root.parentElement;
    if (editor || !stage) return;
    // Let go of anything held, so the game doesn't keep walking.
    padPointer = null;
    setDirs([]);
    for (const r of releases) r();

    const before = copy(state);
    let selected: ControlId | null = null;
    const frames = {} as Record<ControlId, HTMLElement>;
    const hint = h('p', null, 'Drag a control to move it. Tap one to change its size.');
    const sizeInput = h('input', { type: 'range', min: String(MIN_SCALE * 100), max: String(MAX_SCALE * 100), step: '5', value: '100', disabled: true, 'aria-label': 'Size' });
    const sizeOut = h('output', null, '');
    const sizeRow = h('label', { class: 'tc-row off' }, h('span', null, 'Size'), sizeInput, sizeOut);
    const visInput = h('input', { type: 'range', min: String(MIN_OPACITY * 100), max: '100', step: '5', value: String(Math.round(state.opacity * 100)), 'aria-label': 'Visibility' });
    const visOut = h('output', null, `${Math.round(state.opacity * 100)}%`);

    const showSelection = () => {
      for (const id of CONTROL_IDS) frames[id].classList.toggle('selected', id === selected);
      if (!selected) {
        hint.textContent = 'Drag a control to move it. Tap one to change its size.';
        sizeInput.disabled = true;
        sizeRow.classList.add('off');
        sizeOut.textContent = '';
        return;
      }
      const scale = placeOf(orientation(), selected).scale;
      hint.textContent = `${LABELS[selected]}: drag to move it, or change its size below.`;
      sizeInput.disabled = false;
      sizeRow.classList.remove('off');
      sizeInput.value = String(Math.round(scale * 100));
      sizeOut.textContent = `${Math.round(scale * 100)}%`;
    };
    const sync = () => {
      apply();
      const s = stage.getBoundingClientRect();
      for (const id of CONTROL_IDS) {
        const r = els[id].getBoundingClientRect();
        const f = frames[id];
        f.style.left = `${r.left - s.left - 6}px`;
        f.style.top = `${r.top - s.top - 6}px`;
        f.style.width = `${r.width + 12}px`;
        f.style.height = `${r.height + 12}px`;
      }
      showSelection();
    };
    /** Where the panel is now, in px from the screen's top left corner. */
    let panelAt: { x: number; y: number } | null = null;
    /** Moves the panel off the controls: to the spot that covers the least of them, nearest to where it was. */
    const placePanel = () => {
      const s = stage.getBoundingClientRect();
      const pw = panel.offsetWidth;
      const ph = panel.offsetHeight;
      const boxes = CONTROL_IDS.map((id) => {
        const r = frames[id].getBoundingClientRect();
        return { left: r.left - s.left, right: r.right - s.left, top: r.top - s.top, bottom: r.bottom - s.top };
      });
      const covered = (x: number, y: number) =>
        boxes.reduce((sum, b) => sum + Math.max(0, Math.min(x + pw, b.right) - Math.max(x, b.left)) * Math.max(0, Math.min(y + ph, b.bottom) - Math.max(y, b.top)), 0);
      const minY = insets.top + 8;
      const maxY = Math.max(minY, s.height - insets.bottom - 8 - ph);
      const mid = (s.width - pw) / 2;
      const xs = [mid];
      // On a wide screen the panel can also sit to the left or the right.
      const leftX = insets.left + 8;
      if (mid - leftX > 40) xs.push(leftX, s.width - insets.right - 8 - pw);
      const was = panelAt ?? { x: mid, y: minY };
      let best = { x: mid, y: minY, score: Infinity, move: Infinity };
      for (const x of xs) {
        for (let y = minY; ; y = Math.min(maxY, y + 4)) {
          const score = covered(x, y);
          const move = Math.hypot(x - was.x, y - was.y);
          if (score < best.score || (score === best.score && move < best.move)) best = { x, y, score, move };
          if (y >= maxY) break;
        }
      }
      panelAt = { x: best.x, y: best.y };
      panel.style.left = `${Math.round(best.x)}px`;
      panel.style.top = `${Math.round(best.y)}px`;
    };

    for (const id of CONTROL_IDS) {
      const f = h('div', { class: `tc-frame ${id === 'menu' || id === 'dash' ? 'pill' : 'round'}`, 'aria-label': LABELS[id] });
      let pid: number | null = null;
      let start = { x: 0, y: 0 };
      let from = { x: 0, y: 0 };
      f.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        pid = e.pointerId;
        f.setPointerCapture(e.pointerId);
        f.classList.add('dragging');
        panel.classList.add('faded');
        start = { x: e.clientX, y: e.clientY };
        from = { ...centres[id] };
        selected = id;
        showSelection();
      });
      f.addEventListener('pointermove', (e) => {
        if (e.pointerId !== pid) return;
        setPlace(id, from.x + e.clientX - start.x, from.y + e.clientY - start.y, placeOf(orientation(), id).scale);
        sync();
      });
      const end = (e: PointerEvent) => {
        if (e.pointerId !== pid) return;
        pid = null;
        f.classList.remove('dragging');
        panel.classList.remove('faded');
        placePanel();
      };
      f.addEventListener('pointerup', end);
      f.addEventListener('pointercancel', end);
      frames[id] = f;
    }

    sizeInput.addEventListener('input', () => {
      if (!selected) return;
      const scale = Number(sizeInput.value) / 100;
      setPlace(selected, centres[selected].x, centres[selected].y, scale);
      sync();
      placePanel();
    });
    visInput.addEventListener('input', () => {
      state.opacity = Number(visInput.value) / 100;
      visOut.textContent = `${visInput.value}%`;
      apply();
    });

    const close = () => {
      layer.remove();
      editor = null;
    };
    const reset = () => {
      delete state[orientation()];
      state.opacity = 1;
      visInput.value = '100';
      visOut.textContent = '100%';
      sync();
    };
    const cancel = () => {
      for (const o of ['portrait', 'landscape'] as const) delete state[o];
      Object.assign(state, copy(before));
      close();
      apply();
    };
    const done = () => {
      close();
      options.onSave?.(copy(state));
    };

    const panel = h(
      'div',
      { class: 'tc-panel' },
      h('h2', null, 'Adjust touch controls'),
      hint,
      sizeRow,
      h('label', { class: 'tc-row' }, h('span', null, 'Visibility'), visInput, visOut),
      h('p', { class: 'small' }, 'Portrait and landscape are saved separately.'),
      h(
        'div',
        { class: 'tc-panel-buttons' },
        h('button', { class: 'btn secondary', onClick: reset }, 'Reset'),
        h('button', { class: 'btn secondary', onClick: cancel }, 'Cancel'),
        h('button', { class: 'btn primary', onClick: done }, 'Done'),
      ),
    );
    // Tapping the empty screen clears the selection.
    const layer = h('div', { class: 'tc-editor', role: 'dialog', 'aria-label': 'Adjust touch controls' }, panel, ...CONTROL_IDS.map((id) => frames[id]));
    layer.addEventListener('pointerdown', (e) => {
      if (e.target === layer) {
        selected = null;
        showSelection();
      }
    });
    layer.addEventListener('contextmenu', (e) => e.preventDefault());
    stage.append(layer);
    editor = {
      layer,
      sync: () => {
        sync();
        placePanel();
      },
    };
    editor.sync();
  };

  const resized = new ResizeObserver(() => {
    if (editor) editor.sync();
    else apply();
  });
  resized.observe(root);
  controllers.set(root, {
    edit,
    dispose: () => {
      resized.disconnect();
      editor?.layer.remove();
      editor = null;
    },
  });
  return root;
}
