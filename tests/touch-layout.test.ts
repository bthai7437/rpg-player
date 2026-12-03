/** Placing the on-screen touch controls (src/app/touch-layout.ts). */
import { describe, expect, it } from 'vitest';
import { CONTROL_IDS, centreOf, clampCentre, cleanLayout, defaultLayout, placeAt, type ControlId, type Insets, type Orientation } from '../src/app/touch-layout';

const screens: Record<Orientation, { w: number; h: number; insets: Insets }> = {
  // An iPhone 15-sized screen, in CSS px.
  portrait: { w: 393, h: 852, insets: { top: 59, right: 0, bottom: 34, left: 0 } },
  landscape: { w: 852, h: 393, insets: { top: 0, right: 59, bottom: 21, left: 59 } },
};
/** Unscaled sizes as drawn by styles.css (Menu and Dash are about this wide). */
const sizes: Record<ControlId, { w: number; h: number }> = {
  pad: { w: 148, h: 148 },
  a: { w: 68, h: 68 },
  b: { w: 68, h: 68 },
  menu: { w: 66, h: 34 },
  dash: { w: 62, h: 34 },
};

describe('placeAt and centreOf', () => {
  it('measure from the nearest edges and give the same centre back', () => {
    const { w, h } = screens.portrait;
    for (const [x, y] of [[40, 60], [350, 60], [40, 800], [350, 800], [196, 426]]) {
      expect(centreOf(placeAt(x, y, w, h, 1), w, h)).toEqual({ x, y });
    }
    expect(placeAt(350, 800, w, h, 1.5)).toEqual({ x: 43, y: 52, fromRight: true, fromBottom: true, scale: 1.5 });
    expect(placeAt(40, 60, w, h, 1)).toEqual({ x: 40, y: 60, scale: 1 });
  });

  it('keep a control the same distance from its edges when the screen grows', () => {
    // Safari's toolbars come and go, which changes the height.
    const p = placeAt(300, 700, 393, 760, 1);
    expect(centreOf(p, 393, 852)).toEqual({ x: 300, y: 792 });
  });
});

describe('clampCentre', () => {
  it('keeps a control fully on the screen', () => {
    expect(clampCentre(10, 10, 74, 74, 393, 852)).toEqual({ x: 74, y: 74 });
    expect(clampCentre(500, 900, 34, 34, 393, 852)).toEqual({ x: 359, y: 818 });
    expect(clampCentre(200, 400, 34, 34, 393, 852)).toEqual({ x: 200, y: 400 });
  });
});

describe('defaultLayout', () => {
  for (const o of ['portrait', 'landscape'] as const) {
    it(`fits the ${o} screen, clear of the edges it keeps for the system, without overlaps`, () => {
      const { w, h, insets } = screens[o];
      const layout = defaultLayout(o, insets);
      const boxes = CONTROL_IDS.map((id) => {
        const p = layout[id];
        const c = centreOf(p, w, h);
        const hw = (sizes[id].w * p.scale) / 2;
        const hh = (sizes[id].h * p.scale) / 2;
        return { id, left: c.x - hw, right: c.x + hw, top: c.y - hh, bottom: c.y + hh };
      });
      for (const b of boxes) {
        expect(b.left, b.id).toBeGreaterThanOrEqual(0);
        expect(b.right, b.id).toBeLessThanOrEqual(w);
        expect(b.top, b.id).toBeGreaterThanOrEqual(insets.top);
        expect(b.bottom, b.id).toBeLessThanOrEqual(h - insets.bottom);
      }
      for (const a of boxes) {
        for (const b of boxes) {
          if (a === b) continue;
          const apart = a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
          expect(apart, `${a.id} and ${b.id}`).toBe(true);
        }
      }
    });
  }
});

describe('cleanLayout', () => {
  it('starts from fully solid controls at their default spots', () => {
    expect(cleanLayout(undefined)).toEqual({ v: 1, opacity: 1 });
    expect(cleanLayout('nonsense')).toEqual({ v: 1, opacity: 1 });
  });

  it('keeps good entries, limits sizes and visibility, and drops broken ones', () => {
    const l = cleanLayout({
      v: 1,
      opacity: 0.05,
      portrait: {
        pad: { x: 80, y: 90, fromBottom: true, scale: 5 },
        a: { x: 'far', y: 3, scale: 1 },
        nonsense: { x: 1, y: 2, scale: 1 },
      },
      landscape: { b: { x: 40, y: 50, fromRight: true, fromBottom: false, scale: 0.1 } },
    });
    expect(l).toEqual({
      v: 1,
      opacity: 0.2,
      portrait: { pad: { x: 80, y: 90, fromBottom: true, scale: 2 } },
      landscape: { b: { x: 40, y: 50, fromRight: true, scale: 0.5 } },
    });
  });
});
