/** Placing the on-screen touch controls (src/app/touch-layout.ts). */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONTROLS,
  DEFAULT_IDS,
  MAX_CONTROLS,
  MENU_ID,
  centreOf,
  clampCentre,
  cleanLayout,
  defaultLayout,
  faceOf,
  freeSpot,
  isDoes,
  nameOf,
  newControl,
  placeAt,
  placeFor,
  shapeOf,
  type DefaultId,
  type Insets,
  type Orientation,
} from '../src/app/touch-layout';
import { KEYBOARD_KEYS } from '../src/runtime/keys';

const screens: Record<Orientation, { w: number; h: number; insets: Insets }> = {
  // An iPhone 15-sized screen, in CSS px.
  portrait: { w: 393, h: 852, insets: { top: 59, right: 0, bottom: 34, left: 0 } },
  landscape: { w: 852, h: 393, insets: { top: 0, right: 59, bottom: 21, left: 59 } },
};
/** Unscaled sizes as drawn by styles.css (Menu and Dash are about this wide). */
const sizes: Record<DefaultId, { w: number; h: number }> = {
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
      const boxes = DEFAULT_IDS.map((id) => {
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

describe('what controls do', () => {
  it('names game buttons and keyboard keys, and draws each in a fitting shape', () => {
    expect(DEFAULT_CONTROLS.map((c) => faceOf(c.does))).toEqual(['', 'B', 'A', 'Menu', 'Dash']);
    expect(nameOf('pad')).toBe('Direction pad');
    expect(nameOf('ok')).toBe('OK (A)');
    expect(nameOf('pageup')).toBe('Page up (L)');
    expect(nameOf('key:KeyS')).toBe('S key');
    expect(nameOf('key:Space')).toBe('Space bar');
    expect(faceOf('key:ControlLeft')).toBe('Ctrl');
    expect(faceOf('key:Digit7')).toBe('7');
    expect(['pad', 'ok', 'cancel', 'pagedown', 'left', 'menu', 'key:KeyF', 'key:Escape'].map((d) => shapeOf(d as never))).toEqual([
      'pad', 'big', 'big', 'round', 'round', 'pill', 'key', 'key',
    ]);
  });

  it('accepts only known buttons and keys', () => {
    for (const ok of ['pad', 'ok', 'right', 'key:KeyA', 'key:Digit0', 'key:ShiftLeft']) expect(isDoes(ok), ok).toBe(true);
    for (const bad of ['', 'jump', 'key:', 'key:F5', 'key:constructor', 'key:keya', 3, null]) expect(isDoes(bad), String(bad)).toBe(false);
  });

  it('keyboard keys carry the key and keyCode games read', () => {
    expect(KEYBOARD_KEYS.get('KeyA')).toEqual(['a', 65, 'A']);
    expect(KEYBOARD_KEYS.get('KeyZ')).toEqual(['z', 90, 'Z']);
    expect(KEYBOARD_KEYS.get('Digit9')).toEqual(['9', 57, '9']);
    expect(KEYBOARD_KEYS.get('Space')).toEqual([' ', 32, 'Space']);
    expect(KEYBOARD_KEYS.size).toBe(43);
  });

  it('a new button gets a free id and the first game button nobody has yet', () => {
    expect(newControl(DEFAULT_CONTROLS)).toEqual({ id: 'k1', does: 'pageup' });
    expect(newControl([...DEFAULT_CONTROLS, { id: 'k1', does: 'pageup' }, { id: 'k3', does: 'pagedown' }])).toEqual({ id: 'k2', does: 'key:Space' });
    expect(newControl([])).toEqual({ id: 'k1', does: 'ok' });
  });
});

describe('placeFor', () => {
  const { insets } = screens.portrait;
  it('uses a control\'s own spot, then its starting spot, then its spot in the other orientation', () => {
    const own = { x: 10, y: 20, scale: 1 };
    const there = { x: 50, y: 60, fromRight: true, scale: 1.5 };
    const layout = { v: 1 as const, opacity: 1, portrait: { a: own }, landscape: { a: there, k1: there } };
    expect(placeFor(layout, 'portrait', 'a', insets)).toEqual(own);
    expect(placeFor(layout, 'portrait', 'b', insets)).toEqual(defaultLayout('portrait', insets).b);
    expect(placeFor(layout, 'portrait', 'k1', insets)).toEqual(there);
    expect(placeFor(layout, 'portrait', 'k2', insets)).toBeNull();
  });
});

describe('freeSpot', () => {
  const area = { left: 0, top: 0, right: 400, bottom: 300 };
  it('gives the wanted spot when it is clear', () => {
    expect(freeSpot({ x: 200, y: 152 }, 20, 20, [], area)).toEqual({ x: 200, y: 152 });
  });

  it('moves clear of other controls, keeping a gap, to the nearest spot', () => {
    const taken = [{ left: 150, top: 100, right: 250, bottom: 200 }];
    const spot = freeSpot({ x: 200, y: 140 }, 20, 20, taken, area, 8)!;
    expect(spot).toEqual({ x: 200, y: 72 });
    const b = { left: spot.x - 20, top: spot.y - 20, right: spot.x + 20, bottom: spot.y + 20 };
    expect(b.bottom + 8).toBeLessThanOrEqual(taken[0].top);
  });

  it('stays inside the area, and gives up when nothing fits', () => {
    expect(freeSpot({ x: -50, y: 500 }, 20, 20, [], area)).toEqual({ x: 20, y: 280 });
    expect(freeSpot({ x: 200, y: 150 }, 20, 20, [{ left: 0, top: 0, right: 400, bottom: 300 }], area)).toBeNull();
  });
});

describe('cleanLayout with added, removed and changed controls', () => {
  it('keeps the controls and the spots of each', () => {
    const controls = [
      { id: 'pad', does: 'pad' },
      { id: 'a', does: 'key:KeyS' },
      { id: 'k1', does: 'dash' },
    ];
    const l = cleanLayout({ v: 1, opacity: 1, controls, portrait: { k1: { x: 1, y: 2, scale: 1 }, b: { x: 3, y: 4, scale: 1 } } });
    // The B button was removed, so its old spot goes too.
    expect(l).toEqual({ v: 1, opacity: 1, controls, portrait: { k1: { x: 1, y: 2, scale: 1 } } });
  });

  it('leaves out a list that matches the starting one, and keeps an empty one', () => {
    expect(cleanLayout({ v: 1, opacity: 1, controls: DEFAULT_CONTROLS.map((c) => ({ ...c })) })).toEqual({ v: 1, opacity: 1 });
    expect(cleanLayout({ v: 1, opacity: 1, controls: [] })).toEqual({ v: 1, opacity: 1, controls: [] });
  });

  it('drops broken entries, repeated ids, a second pad and anything past the limit', () => {
    const l = cleanLayout({
      v: 1,
      opacity: 1,
      controls: [
        { id: 'pad', does: 'pad' },
        { id: 'k1', does: 'pad' },
        { id: 'k2', does: 'jump' },
        { id: 'constructor', does: 'ok' },
        { id: 'pad', does: 'ok' },
        null,
        { id: 'k3', does: 'key:KeyQ' },
        ...Array.from({ length: 30 }, (_, i) => ({ id: `k${i + 10}`, does: 'ok' })),
      ],
    });
    expect(l.controls?.length).toBe(MAX_CONTROLS);
    expect(l.controls?.slice(0, 3)).toEqual([
      { id: 'pad', does: 'pad' },
      { id: 'k3', does: 'key:KeyQ' },
      { id: 'k10', does: 'ok' },
    ]);
  });

  it('starts over from the usual controls when a saved list has nothing usable in it', () => {
    expect(cleanLayout({ v: 1, opacity: 1, controls: [{ id: 'x', does: 'nothing' }] })).toEqual({ v: 1, opacity: 1 });
  });
});

describe('game menu button spot', () => {
  const none: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
  it('has no spot until moved, so it stays in its usual corner', () => {
    expect(placeFor(cleanLayout({ v: 1, opacity: 1 }), 'portrait', MENU_ID, none)).toBeNull();
  });
  it('keeps a moved spot when the layout is saved, and uses it in the other orientation until moved there', () => {
    const l = cleanLayout({ v: 1, opacity: 1, portrait: { [MENU_ID]: { x: 40, y: 200, fromRight: true, scale: 1 } } });
    expect(l.portrait?.[MENU_ID]).toEqual({ x: 40, y: 200, fromRight: true, scale: 1 });
    expect(placeFor(l, 'landscape', MENU_ID, none)).toEqual({ x: 40, y: 200, fromRight: true, scale: 1 });
    expect(l.controls).toBeUndefined();
  });
});
