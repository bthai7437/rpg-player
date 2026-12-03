/**
 * Where the on-screen touch controls sit: the saved layout, the starting
 * spots, and the arithmetic for placing them. No page access here, so the
 * tests can load it.
 */
export const CONTROL_IDS = ['pad', 'b', 'a', 'menu', 'dash'] as const;
export type ControlId = (typeof CONTROL_IDS)[number];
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
export type Layout = Record<ControlId, Place>;

/** What is saved for a game. Controls not listed for an orientation stay at their default spot. */
export interface TouchLayout {
  v: 1;
  /** How solid the controls look, 0.2 to 1. */
  opacity: number;
  portrait?: Partial<Layout>;
  landscape?: Partial<Layout>;
}

export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const MIN_SCALE = 0.5;
export const MAX_SCALE = 2;
export const MIN_OPACITY = 0.2;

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

/** A saved layout made safe to use: unknown or broken entries are dropped. */
export function cleanLayout(raw: unknown): TouchLayout {
  const out: TouchLayout = { v: 1, opacity: 1 };
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.opacity === 'number' && Number.isFinite(r.opacity)) out.opacity = Math.min(1, Math.max(MIN_OPACITY, r.opacity));
  for (const o of ['portrait', 'landscape'] as const) {
    const side = r[o];
    if (!side || typeof side !== 'object') continue;
    const places: Partial<Layout> = {};
    for (const id of CONTROL_IDS) {
      const p = (side as Record<string, unknown>)[id] as Partial<Place> | undefined;
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      const scale = Number.isFinite(p.scale) ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, p.scale!)) : 1;
      places[id] = { x: p.x!, y: p.y!, scale, ...(p.fromRight ? { fromRight: true } : {}), ...(p.fromBottom ? { fromBottom: true } : {}) };
    }
    if (Object.keys(places).length) out[o] = places;
  }
  return out;
}

const round = (n: number) => Math.round(n * 10) / 10;
