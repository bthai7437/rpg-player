/**
 * On-screen controls drawn over the game: at first a D-pad plus OK, Cancel,
 * Menu and Dash. They send the same keys a keyboard would. They show in every
 * game until the player hides them for that game (MV and MZ games also take
 * taps on the picture).
 *
 * In "Adjust touch controls" the player can drag a control to move it, tap
 * one to change its size or what it does (any game button, or a keyboard key
 * for games that use more keys), add buttons, remove controls, and set how
 * solid they all look. Spots are kept separately for portrait and landscape,
 * measured from the nearest edges of the screen, so they stay put when the
 * browser's toolbars come and go. Which controls there are, and what each
 * does, is the same in both.
 */
import { KEYBOARD_KEYS } from '../runtime/keys';
import type { ShimApi } from '../runtime/mvmz';
import { h } from './dom';
import {
  DEFAULT_CONTROLS,
  GAME_BUTTONS,
  MAX_CONTROLS,
  MENU_HALF,
  MENU_ID,
  MAX_SCALE,
  MIN_OPACITY,
  MIN_SCALE,
  centreOf,
  clampCentre,
  cleanLayout,
  faceOf,
  freeSpot,
  isDoes,
  nameOf,
  newControl,
  placeAt,
  placeFor,
  shapeOf,
  type Box,
  type ControlSpec,
  type Does,
  type GameButton,
  type Insets,
  type Orientation,
  type Place,
  type TouchLayout,
} from './touch-layout';

export type { TouchLayout } from './touch-layout';

type Dir = 'up' | 'down' | 'left' | 'right';

export interface TouchControlsOptions {
  layout?: TouchLayout | null;
  /** The game menu button: it can be moved in "Adjust touch controls" too (it stays when the controls hide). */
  menuButton?: HTMLElement;
  /** Called with the new layout when the player taps Done after adjusting. */
  onSave?: (layout: TouchLayout) => void;
}

const copy = (l: TouchLayout): TouchLayout => JSON.parse(JSON.stringify(l)) as TouchLayout;
const HINT = 'Drag a control to move it. Tap one to change its size or what it does.';
const MENU_NAME = 'Game menu button';

interface Controller {
  edit(): void;
  editing(): boolean;
  dispose(): void;
}
const controllers = new WeakMap<HTMLElement, Controller>();

/** Opens "Adjust touch controls" for controls made by createTouchControls (they must be on the page). */
export function editTouchControls(el: HTMLElement): void {
  controllers.get(el)?.edit();
}

/** True while "Adjust touch controls" is open for these controls. */
export function isEditingTouchControls(el: HTMLElement): boolean {
  return controllers.get(el)?.editing() ?? false;
}

/** Stops the controls from following screen size changes; call when removing them. */
export function disposeTouchControls(el: HTMLElement): void {
  controllers.get(el)?.dispose();
}

export function createTouchControls(api: () => ShimApi | undefined, options: TouchControlsOptions = {}): HTMLElement {
  /** Gives the game what a control does: a game button, or a keyboard key. */
  const fire = (does: Does, down: boolean) => {
    const game = api();
    if (!game || does === 'pad') return;
    if (does.startsWith('key:')) game.key?.(does.slice(4), down);
    else game.press(does as GameButton, down);
  };
  const state = cleanLayout(options.layout);
  const controlsOf = (): readonly ControlSpec[] => state.controls ?? DEFAULT_CONTROLS;
  /** Puts another layout in place of the one in use. */
  const replaceState = (l: TouchLayout) => {
    for (const k of Object.keys(state)) delete (state as unknown as Record<string, unknown>)[k];
    Object.assign(state, copy(l));
  };

  const root = h('div', { class: 'touch-controls' });
  root.addEventListener('contextmenu', (e) => e.preventDefault());
  // A control is used by holding a finger on it, which an iPhone takes as the start
  // of a text selection: up comes its magnifier. Cancelling each touch's start stops
  // that (user-select: none alone doesn't). The controls work from pointer events,
  // which still come. The box itself lets touches through, so only touches on the
  // controls get here.
  root.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
  /** Each control's element, by id. */
  let els = new Map<string, HTMLElement>();
  /** Lets go of each control, so the game doesn't keep walking. */
  let releases: Array<() => void> = [];
  const releaseAll = () => {
    for (const r of releases) r();
  };

  // ---- D-pad: one round pad, direction from the finger's angle (8-way) ----
  const makePad = (): HTMLElement => {
    const pad = h('div', { class: 'tc-control tc-pad', 'aria-label': 'Direction pad' },
      h('span', { class: 'tc-arrow up' }), h('span', { class: 'tc-arrow down' }),
      h('span', { class: 'tc-arrow left' }), h('span', { class: 'tc-arrow right' }),
    );
    const held = new Set<Dir>();
    const setDirs = (dirs: Dir[]) => {
      for (const d of [...held]) if (!dirs.includes(d)) { held.delete(d); fire(d, false); pad.classList.remove(`on-${d}`); }
      for (const d of dirs) if (!held.has(d)) { held.add(d); fire(d, true); pad.classList.add(`on-${d}`); }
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
    releases.push(() => {
      padPointer = null;
      setDirs([]);
    });
    return pad;
  };

  // ---- Buttons ----
  const makeButton = (does: Does): HTMLElement => {
    const el = h('button', { class: `tc-control tc-btn ${shapeOf(does)}`, 'aria-label': nameOf(does), 'data-does': does }, faceOf(does));
    let pid: number | null = null;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      pid = e.pointerId;
      el.setPointerCapture(e.pointerId);
      el.classList.add('on');
      fire(does, true);
    });
    const release = () => {
      if (pid === null) return;
      pid = null;
      el.classList.remove('on');
      fire(does, false);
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

  /** Makes the controls afresh: at the start, and after one is added, removed or changed. */
  const build = () => {
    releaseAll();
    releases = [];
    els = new Map(controlsOf().map((c) => [c.id, c.does === 'pad' ? makePad() : makeButton(c.does)]));
    root.replaceChildren(...els.values());
  };
  build();

  // ---- Placing the controls ----
  let insets: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
  const centres = new Map<string, { x: number; y: number }>();
  const size = () => ({ w: root.clientWidth, h: root.clientHeight });
  const orientation = (): Orientation => (root.clientWidth > root.clientHeight ? 'landscape' : 'portrait');
  /** The edges the phone keeps for itself (notch, home bar): styles.css pads the controls' box by them. */
  const readInsets = () => {
    const cs = getComputedStyle(root);
    insets = { top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0, bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0 };
  };
  const placeOf = (o: Orientation, id: string): Place => placeFor(state, o, id, insets) ?? { x: root.clientWidth / 2, y: root.clientHeight / 2, scale: 1 };
  /** A control's element, or the menu button's. */
  const elOf = (id: string): HTMLElement | undefined => (id === MENU_ID ? options.menuButton : els.get(id));
  const halfSize = (id: string, scale: number) => {
    if (id === MENU_ID) return { w: MENU_HALF, h: MENU_HALF };
    const el = els.get(id);
    return { w: ((el?.offsetWidth ?? 0) * scale) / 2, h: ((el?.offsetHeight ?? 0) * scale) / 2 };
  };
  /** Where an element is drawn, in px from the screen's top left corner. */
  const boxOf = (el: Element): Box => {
    const s = root.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return { left: r.left - s.left, top: r.top - s.top, right: r.right - s.left, bottom: r.bottom - s.top };
  };

  const apply = () => {
    const { w, h: ht } = size();
    if (!w || !ht) return;
    readInsets();
    const o = orientation();
    root.style.opacity = String(state.opacity);
    for (const [id, el] of els) {
      const p = placeOf(o, id);
      const half = halfSize(id, p.scale);
      const want = centreOf(p, w, ht);
      const c = clampCentre(want.x, want.y, half.w, half.h, w, ht);
      centres.set(id, c);
      el.style.left = `${c.x}px`;
      el.style.top = `${c.y}px`;
      el.style.transform = `translate(-50%, -50%) scale(${p.scale})`;
    }
    const menu = options.menuButton;
    if (menu) {
      placeMenuButton(menu, state, o);
      const b = boxOf(menu);
      centres.set(MENU_ID, { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 });
    }
  };
  /** Stores a control's spot where it is now drawn, with a new size if given. */
  const setPlace = (id: string, x: number, y: number, scale: number) => {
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
    releaseAll();

    const before = copy(state);
    let selected: string | null = null;
    /** A frame over each control, to drag it or pick it. */
    let frames = new Map<string, HTMLElement>();
    const specOf = (id: string | null) => controlsOf().find((c) => c.id === id);

    const hint = h('p', null, HINT);
    const doesInput = h('select', { 'aria-label': 'What it does', disabled: true });
    const doesRow = h('label', { class: 'tc-row does' }, h('span', null, 'Does'), doesInput);
    const sizeInput = h('input', { type: 'range', min: String(MIN_SCALE * 100), max: String(MAX_SCALE * 100), step: '5', value: '100', disabled: true, 'aria-label': 'Size' });
    const sizeOut = h('output', null, '');
    const sizeRow = h('label', { class: 'tc-row' }, h('span', null, 'Size'), sizeInput, sizeOut);
    const visInput = h('input', { type: 'range', min: String(MIN_OPACITY * 100), max: '100', step: '5', value: String(Math.round(state.opacity * 100)), 'aria-label': 'Visibility' });
    const visOut = h('output', null, `${Math.round(state.opacity * 100)}%`);
    const visRow = h('label', { class: 'tc-row' }, h('span', null, 'Visibility'), visInput, visOut);
    const sidesNote = h('p', { class: 'small' }, 'Portrait and landscape keep their own spots and sizes.');
    const addBtn = h('button', { class: 'btn secondary' }, 'Add button');
    const removeBtn = h('button', { class: 'btn secondary remove', disabled: true }, 'Remove');

    /** The choices for what the selected control does: the pad (unless another control is it), game buttons, and the keys this game reads. */
    const fillDoes = (spec: ControlSpec | undefined) => {
      if (!spec) {
        doesInput.replaceChildren(h('option', { value: '' }, '–'));
        return;
      }
      const option = (does: Does) => h('option', { value: does }, nameOf(does));
      const readable = api()?.keys;
      const keys = [...KEYBOARD_KEYS.keys()].filter((k) => !readable || readable.includes(k) || spec.does === `key:${k}`);
      const padElsewhere = controlsOf().some((c) => c.does === 'pad' && c.id !== spec.id);
      doesInput.replaceChildren(
        ...(padElsewhere ? [] : [option('pad')]),
        h('optgroup', { label: 'Game buttons' }, ...GAME_BUTTONS.map(option)),
        h('optgroup', { label: 'Keyboard keys' }, ...keys.map((k) => option(`key:${k}`))),
      );
      doesInput.value = spec.does;
    };
    const showSize = () => {
      const spec = specOf(selected);
      const scale = spec ? placeOf(orientation(), spec.id).scale : 1;
      sizeInput.value = String(Math.round(scale * 100));
      sizeOut.textContent = spec ? `${Math.round(scale * 100)}%` : '';
    };
    /** Shows which control is picked, and what can be changed about it. */
    const showSelection = () => {
      const spec = specOf(selected);
      const menu = selected === MENU_ID && !!options.menuButton;
      if (!spec && !menu) selected = null;
      for (const [id, f] of frames) f.classList.toggle('selected', id === selected);
      hint.textContent = spec
        ? `${nameOf(spec.does)}: drag to move it, or change it below. Tap an empty spot to go back.`
        : menu
          ? `${MENU_NAME}: drag to move it. Tap an empty spot to go back.`
          : HINT;
      doesInput.disabled = sizeInput.disabled = removeBtn.disabled = !spec;
      // A control picked: what it does, its size, Remove. Nothing picked: settings for them all.
      doesRow.hidden = sizeRow.hidden = removeBtn.hidden = !spec;
      visRow.hidden = sidesNote.hidden = !!spec || menu;
      addBtn.disabled = controlsOf().length >= MAX_CONTROLS;
      fillDoes(spec);
      showSize();
    };
    const sync = () => {
      apply();
      for (const [id, f] of frames) {
        const el = elOf(id);
        if (!el) continue;
        const b = boxOf(el);
        f.style.left = `${b.left - 6}px`;
        f.style.top = `${b.top - 6}px`;
        f.style.width = `${b.right - b.left + 12}px`;
        f.style.height = `${b.bottom - b.top + 12}px`;
      }
      showSize();
    };
    /** Where the panel is now, in px from the screen's top left corner. */
    let panelAt: { x: number; y: number } | null = null;
    /** Moves the panel off the controls: to the spot that covers the least of them, nearest to where it was. */
    const placePanel = () => {
      const s = stage.getBoundingClientRect();
      const pw = panel.offsetWidth;
      const ph = panel.offsetHeight;
      const boxes = [...frames.values()].map((f) => {
        const r = f.getBoundingClientRect();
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

    const buildFrames = () => {
      for (const f of frames.values()) f.remove();
      frames = new Map();
      const all = controlsOf().map(({ id, does }) => ({ id, shape: shapeOf(does), name: nameOf(does) }));
      if (options.menuButton) all.push({ id: MENU_ID, shape: 'round', name: MENU_NAME });
      for (const { id, shape, name } of all) {
        const f = h('div', { class: `tc-frame ${shape === 'pill' || shape === 'key' ? shape : 'round'}`, 'aria-label': name });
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
          from = { ...(centres.get(id) ?? start) };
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
        frames.set(id, f);
        layer.append(f);
      }
    };
    /** After the controls change: new frames, then everything where it belongs. */
    const refresh = () => {
      buildFrames();
      sync();
      showSelection();
      placePanel();
    };

    const add = () => {
      const list = controlsOf();
      if (list.length >= MAX_CONTROLS) return;
      const spec = newControl(list);
      state.controls = [...list, spec];
      build();
      apply();
      // It goes next to the picked button (else OK, else the last button), in the nearest spot clear of the others.
      const { w, h: ht } = size();
      const o = orientation();
      const buttons = list.filter((c) => c.does !== 'pad');
      const near = buttons.find((c) => c.id === selected) ?? buttons.find((c) => c.does === 'ok') ?? buttons[buttons.length - 1];
      const scale = near ? placeOf(o, near.id).scale : o === 'landscape' ? 0.9 : 1;
      const want = (near && centres.get(near.id)) ?? { x: w * 0.75, y: ht * 0.75 };
      const half = halfSize(spec.id, scale);
      const taken = list.flatMap((c) => {
        const el = els.get(c.id);
        return el ? [boxOf(el)] : [];
      });
      const area = { left: insets.left / 2, top: insets.top, right: w - insets.right / 2, bottom: ht - insets.bottom };
      const spot = freeSpot(want, half.w, half.h, taken, area) ?? want;
      setPlace(spec.id, spot.x, spot.y, scale);
      selected = spec.id;
      refresh();
    };
    const remove = () => {
      const spec = specOf(selected);
      if (!spec) return;
      state.controls = controlsOf().filter((c) => c.id !== spec.id);
      for (const o of ['portrait', 'landscape'] as const) {
        const side = state[o];
        if (side) delete side[spec.id];
      }
      selected = null;
      build();
      refresh();
    };
    doesInput.addEventListener('change', () => {
      const spec = specOf(selected);
      const does = doesInput.value;
      if (!spec || !isDoes(does) || does === spec.does) return;
      state.controls = controlsOf().map((c) => (c.id === spec.id ? { id: c.id, does } : c));
      build();
      refresh();
    });
    sizeInput.addEventListener('input', () => {
      const c = selected ? centres.get(selected) : undefined;
      if (!selected || !c) return;
      setPlace(selected, c.x, c.y, Number(sizeInput.value) / 100);
      sync();
      placePanel();
    });
    visInput.addEventListener('input', () => {
      state.opacity = Number(visInput.value) / 100;
      visOut.textContent = `${visInput.value}%`;
      apply();
    });
    addBtn.addEventListener('click', add);
    removeBtn.addEventListener('click', remove);

    const close = () => {
      layer.remove();
      editor = null;
    };
    const reset = () => {
      replaceState({ v: 1, opacity: 1 });
      visInput.value = '100';
      visOut.textContent = '100%';
      selected = null;
      build();
      refresh();
      hint.textContent = 'Everything is back to how it started. Tap Done to keep it, or Cancel to undo.';
      placePanel();
    };
    const cancel = () => {
      replaceState(before);
      close();
      build();
      apply();
    };
    const done = () => {
      close();
      options.onSave?.(cleanLayout(state));
    };

    const panel = h(
      'div',
      { class: 'tc-panel' },
      h('h2', null, 'Adjust touch controls'),
      hint,
      doesRow,
      sizeRow,
      visRow,
      h('div', { class: 'tc-panel-buttons' }, addBtn, removeBtn),
      sidesNote,
      h(
        'div',
        { class: 'tc-panel-buttons' },
        h('button', { class: 'btn secondary', onClick: reset }, 'Reset'),
        h('button', { class: 'btn secondary', onClick: cancel }, 'Cancel'),
        h('button', { class: 'btn primary', onClick: done }, 'Done'),
      ),
    );
    // Tapping the empty screen clears the selection.
    const layer = h('div', { class: 'tc-editor', role: 'dialog', 'aria-label': 'Adjust touch controls' }, panel);
    layer.addEventListener('pointerdown', (e) => {
      if (e.target === layer) {
        selected = null;
        showSelection();
        placePanel();
      }
    });
    layer.addEventListener('contextmenu', (e) => e.preventDefault());
    // No magnifier when holding a frame or the dimmed screen either (as for the controls).
    // The panel keeps its touches: its buttons, list and sliders need them, and it
    // scrolls on a short screen.
    layer.addEventListener(
      'touchstart',
      (e) => {
        if (!panel.contains(e.target as Node)) e.preventDefault();
      },
      { passive: false },
    );
    stage.append(layer);
    editor = {
      layer,
      sync: () => {
        sync();
        placePanel();
      },
    };
    refresh();
  };

  const resized = new ResizeObserver(() => {
    if (editor) editor.sync();
    else apply();
  });
  resized.observe(root);
  controllers.set(root, {
    edit,
    editing: () => !!editor,
    dispose: () => {
      resized.disconnect();
      releaseAll();
      editor?.layer.remove();
      editor = null;
    },
  });
  return root;
}

/**
 * Puts the game menu button where the layout says for this orientation, by
 * the same edges the spot is measured from, so it stays put as the screen
 * changes size. With no spot saved, it goes back to its usual corner.
 */
export function placeMenuButton(btn: HTMLElement, layout: TouchLayout | null, o: Orientation): void {
  const p = layout ? placeFor(layout, o, MENU_ID, { top: 0, right: 0, bottom: 0, left: 0 }) : null;
  const s = btn.style;
  if (!p) {
    s.left = s.right = s.top = s.bottom = '';
    return;
  }
  const at = (v: number) => `${Math.max(0, v - MENU_HALF)}px`;
  if (p.fromRight) [s.left, s.right] = ['auto', at(p.x)];
  else [s.left, s.right] = [at(p.x), 'auto'];
  if (p.fromBottom) [s.top, s.bottom] = ['auto', at(p.y)];
  else [s.top, s.bottom] = [at(p.y), 'auto'];
}

/** Keeps the game menu button in its spot as the screen turns. `layout` gives the layout in use. Returns how to stop. */
export function followMenuButton(btn: HTMLElement, layout: () => TouchLayout | null): () => void {
  const stage = btn.parentElement;
  if (!stage) return () => {};
  const place = () => placeMenuButton(btn, layout(), stage.clientWidth > stage.clientHeight ? 'landscape' : 'portrait');
  const ro = new ResizeObserver(place);
  ro.observe(stage);
  place();
  return () => ro.disconnect();
}
