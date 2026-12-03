/**
 * The on-screen touch controls: which there are, what each does, the saved
 * layout, the starting spots, and the arithmetic for placing them. No page
 * access here, so the tests can load it.
 */
import { KEYBOARD_KEYS } from '../runtime/keys';

/** The buttons every game understands (ShimApi.press). */
export const GAME_BUTTONS = ['ok', 'cancel', 'menu', 'dash', 'pageup', 'pagedown', 'up', 'down', 'left', 'right'] as const;
export type GameButton = (typeof GAME_BUTTONS)[number];
/** What a control does: be the direction pad, press a game button, or press a keyboard key ('key:' + KeyboardEvent.code). */
export type Does = 'pad' | GameButton | `key:${string}`;
/** A control on the screen. Its id keeps its spots; what it does can change. */
export interface ControlSpec {
  id: string;
  does: Does;
}

/** The controls a game starts with. */
export const DEFAULT_CONTROLS: readonly ControlSpec[] = [
  { id: 'pad', does: 'pad' },
  { id: 'b', does: 'cancel' },
  { id: 'a', does: 'ok' },
  { id: 'menu', does: 'menu' },
  { id: 'dash', does: 'dash' },
];
export const DEFAULT_IDS = ['pad', 'b', 'a', 'menu', 'dash'] as const;
export type DefaultId = (typeof DEFAULT_IDS)[number];
/**
 * The id the round game menu button's spot is kept under (it is not one of the
 * controls: it stays when they hide). With no spot saved, styles.css puts it in
 * the top left corner.
 */
export const MENU_ID = 'appmenu';
/** Half the menu button's size (styles.css .player-menu-btn). */
export const MENU_HALF = 32;
/** The most controls a layout keeps. */
export const MAX_CONTROLS = 16;

export type Orientation = 'portrait' | 'landscape';

/** Where a control's centre sits: CSS px from the left (or right) edge and the top (or bottom) edge. */
export interface Place {
  x: number;
  y: number;
  fromRight?: boolean;
  fromBottom?: boolean;
  /** 1 = normal size. */
  scale: number;
}
/** The starting spots of the starting controls. */
export type Layout = Record<DefaultId, Place>;

/** What is saved for a game. */
export interface TouchLayout {
  v: 1;
  /** How solid the controls look, 0.2 to 1. */
  opacity: number;
  /** The controls and what each does. Left out: the starting set (DEFAULT_CONTROLS). */
  controls?: ControlSpec[];
  /** Spots by control id. A control with none here goes where placeFor says. */
  portrait?: Record<string, Place>;
  landscape?: Record<string, Place>;
}

export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** A rectangle on the screen, in CSS px from its top left corner. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const MIN_SCALE = 0.5;
export const MAX_SCALE = 2;
export const MIN_OPACITY = 0.2;

// ---- What the controls do, in words ----

/** The text on each game button, and its name in the editor. */
const BUTTON_TEXT: Record<GameButton, readonly [face: string, name: string]> = {
  ok: ['A', 'OK (A)'],
  cancel: ['B', 'Cancel (B)'],
  menu: ['Menu', 'Menu'],
  dash: ['Dash', 'Dash'],
  pageup: ['L', 'Page up (L)'],
  pagedown: ['R', 'Page down (R)'],
  up: ['↑', 'Up'],
  down: ['↓', 'Down'],
  left: ['←', 'Left'],
  right: ['→', 'Right'],
};

const isGameButton = (v: string): v is GameButton => (GAME_BUTTONS as readonly string[]).includes(v);

export function isDoes(v: unknown): v is Does {
  return typeof v === 'string' && (v === 'pad' || isGameButton(v) || (v.startsWith('key:') && KEYBOARD_KEYS.has(v.slice(4))));
}

/** The text on a control's button (the pad has none). */
export function faceOf(does: Does): string {
  if (does === 'pad') return '';
  if (isGameButton(does)) return BUTTON_TEXT[does][0];
  return KEYBOARD_KEYS.get(does.slice(4))?.[2] ?? '?';
}

/** What a control does, in words. */
export function nameOf(does: Does): string {
  if (does === 'pad') return 'Direction pad';
  if (isGameButton(does)) return BUTTON_TEXT[does][1];
  const label = KEYBOARD_KEYS.get(does.slice(4))?.[2] ?? '?';
  return label === 'Space' ? 'Space bar' : `${label} key`;
}

/** How a control is drawn: the pad, a big round button (OK, Cancel), a small round one, a pill (Menu, Dash), or a keyboard key. */
export type Shape = 'pad' | 'big' | 'round' | 'pill' | 'key';
export function shapeOf(does: Does): Shape {
  if (does === 'pad') return 'pad';
  if (does.startsWith('key:')) return 'key';
  if (does === 'ok' || does === 'cancel') return 'big';
  return faceOf(does).length <= 2 ? 'round' : 'pill';
}

/** A new button: an id not in use, doing the first game button (or else key) that no control does yet. */
export function newControl(list: readonly ControlSpec[]): ControlSpec {
  const ids = new Set(list.map((c) => c.id));
  let n = 1;
  while (ids.has(`k${n}`)) n++;
  const used = new Set<string>(list.map((c) => c.does));
  const choices: Does[] = [...GAME_BUTTONS.slice(0, 6), ...[...KEYBOARD_KEYS.keys()].map((k) => `key:${k}` as const)];
  return { id: `k${n}`, does: choices.find((d) => !used.has(d)) ?? 'ok' };
}

// ---- Where the controls go ----

/**
 * The starting spots. Landscape ones are a little smaller and reach halfway
 * into the side margins iPhones keep for the notch: the notch only covers the
 * middle of that margin, and the game picture leaves little room otherwise.
 */
export function defaultLayout(o: Orientation, s: Insets): Layout {
  if (o === 'portrait') {
    return {
      pad: { x: s.left + 90, y: s.bottom + 96, fromBottom: true, scale: 1 },
      b: { x: s.right + 132, y: s.bottom + 62, fromRight: true, fromBottom: true, scale: 1 },
      a: { x: s.right + 50, y: s.bottom + 104, fromRight: true, fromBottom: true, scale: 1 },
      menu: { x: s.right + 126, y: s.bottom + 176, fromRight: true, fromBottom: true, scale: 1 },
      dash: { x: s.right + 50, y: s.bottom + 176, fromRight: true, fromBottom: true, scale: 1 },
    };
  }
  const left = s.left / 2;
  const right = s.right / 2;
  return {
    pad: { x: left + 78, y: s.bottom + 100, fromBottom: true, scale: 0.9 },
    b: { x: right + 128, y: s.bottom + 64, fromRight: true, fromBottom: true, scale: 0.9 },
    a: { x: right + 54, y: s.bottom + 110, fromRight: true, fromBottom: true, scale: 0.9 },
    menu: { x: right + 122, y: s.bottom + 194, fromRight: true, fromBottom: true, scale: 0.9 },
    dash: { x: right + 52, y: s.bottom + 194, fromRight: true, fromBottom: true, scale: 0.9 },
  };
}

const isDefaultId = (id: string): id is DefaultId => (DEFAULT_IDS as readonly string[]).includes(id);

/**
 * Where a control goes on this screen: its own spot, else its starting spot
 * (for the starting controls), else its spot in the other orientation, which
 * keeps the same distances from the same edges. Null when it has none.
 */
export function placeFor(layout: TouchLayout, o: Orientation, id: string, insets: Insets): Place | null {
  const own = layout[o]?.[id];
  if (own) return own;
  if (id === MENU_ID) return layout[o === 'portrait' ? 'landscape' : 'portrait']?.[id] ?? null;
  if (isDefaultId(id)) return defaultLayout(o, insets)[id];
  return layout[o === 'portrait' ? 'landscape' : 'portrait']?.[id] ?? null;
}

/** The centre of a control on a screen of the given size. */
export function centreOf(p: Place, width: number, height: number): { x: number; y: number } {
  return { x: p.fromRight ? width - p.x : p.x, y: p.fromBottom ? height - p.y : p.y };
}

/** A spot for a centre, measured from the nearest edges. */
export function placeAt(x: number, y: number, width: number, height: number, scale: number): Place {
  const fromRight = x > width / 2;
  const fromBottom = y > height / 2;
  const p: Place = { x: round(fromRight ? width - x : x), y: round(fromBottom ? height - y : y), scale };
  if (fromRight) p.fromRight = true;
  if (fromBottom) p.fromBottom = true;
  return p;
}

/** Keeps a control of the given half-size fully on the screen. */
export function clampCentre(x: number, y: number, halfW: number, halfH: number, width: number, height: number): { x: number; y: number } {
  return {
    x: Math.min(Math.max(x, halfW), Math.max(halfW, width - halfW)),
    y: Math.min(Math.max(y, halfH), Math.max(halfH, height - halfH)),
  };
}

/**
 * The centre nearest `want` for a control of the given half-size that keeps
 * inside `area` and at least `gap` px from every box in `taken`. Null when
 * there is no such spot.
 */
export function freeSpot(want: { x: number; y: number }, halfW: number, halfH: number, taken: readonly Box[], area: Box, gap = 8, step = 4): { x: number; y: number } | null {
  let best: { x: number; y: number; d: number } | null = null;
  for (let y = area.top + halfH; y <= area.bottom - halfH; y += step) {
    for (let x = area.left + halfW; x <= area.right - halfW; x += step) {
      const d = Math.hypot(x - want.x, y - want.y);
      if (best && d >= best.d) continue;
      const clear = taken.every((b) => x + halfW + gap <= b.left || b.right + gap <= x - halfW || y + halfH + gap <= b.top || b.bottom + gap <= y - halfH);
      if (clear) best = { x, y, d };
    }
  }
  return best && { x: best.x, y: best.y };
}

// ---- Saved layouts ----

/** Ids the starting controls have, and those of added buttons (k1, k2…). */
const isControlId = (id: string) => isDefaultId(id) || /^k[0-9]{1,3}$/.test(id);

const sameControls = (a: readonly ControlSpec[], b: readonly ControlSpec[]) =>
  a.length === b.length && a.every((c, i) => c.id === b[i].id && c.does === b[i].does);

/** A saved list of controls made safe to use; undefined when there is none, or nothing in it is usable. */
function cleanControls(raw: unknown): ControlSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ControlSpec[] = [];
  const ids = new Set<string>();
  let pad = false;
  for (const c of raw) {
    if (out.length >= MAX_CONTROLS) break;
    if (!c || typeof c !== 'object') continue;
    const { id, does } = c as Record<string, unknown>;
    if (typeof id !== 'string' || !isControlId(id) || ids.has(id) || !isDoes(does)) continue;
    // One direction pad at most.
    if (does === 'pad') {
      if (pad) continue;
      pad = true;
    }
    ids.add(id);
    out.push({ id, does });
  }
  // A list with nothing usable in it is broken (an empty one means the player removed them all).
  return raw.length && !out.length ? undefined : out;
}

/** A saved layout made safe to use: unknown or broken entries are dropped. */
export function cleanLayout(raw: unknown): TouchLayout {
  const out: TouchLayout = { v: 1, opacity: 1 };
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.opacity === 'number' && Number.isFinite(r.opacity)) out.opacity = Math.min(1, Math.max(MIN_OPACITY, r.opacity));
  const controls = cleanControls(r.controls);
  if (controls && !sameControls(controls, DEFAULT_CONTROLS)) out.controls = controls;
  const ids = [...(controls ?? DEFAULT_CONTROLS).map((c) => c.id), MENU_ID];
  for (const o of ['portrait', 'landscape'] as const) {
    const side = r[o];
    if (!side || typeof side !== 'object') continue;
    const places: Record<string, Place> = {};
    for (const id of ids) {
      if (!Object.prototype.hasOwnProperty.call(side, id)) continue;
      const p = (side as Record<string, unknown>)[id] as Partial<Place> | null;
      if (!p || typeof p !== 'object' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      const scale = Number.isFinite(p.scale) ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, p.scale!)) : 1;
      places[id] = { x: p.x!, y: p.y!, scale, ...(p.fromRight ? { fromRight: true } : {}), ...(p.fromBottom ? { fromBottom: true } : {}) };
    }
    if (Object.keys(places).length) out[o] = places;
  }
  return out;
}

const round = (n: number) => Math.round(n * 10) / 10;
