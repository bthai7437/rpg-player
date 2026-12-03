/** Game controllers: button choices (src/app/gamepad-map.ts) and hiding them from games (src/runtime/gamepads-off.ts). */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PAD_MAP, PAD_BUTTONS, cleanPadMap, heldFrom, padChoices, pressedButtons, usablePads, type PadInfo, type PadState } from '../src/app/gamepad-map';
import { hideGamepads } from '../src/runtime/gamepads-off';
import { KEYBOARD_KEYS } from '../src/runtime/keys';

/** A standard-layout controller with these buttons down and these stick positions. */
const pad = (down: number[] = [], axes: number[] = [0, 0, 0, 0], analog: Record<number, number> = {}): PadState => ({
  buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: down.includes(i), value: down.includes(i) ? 1 : (analog[i] ?? 0) })),
  axes,
});

describe('cleanPadMap', () => {
  it('starts from the standard choices', () => {
    expect(cleanPadMap(null).buttons).toEqual(DEFAULT_PAD_MAP);
    expect(cleanPadMap(undefined).buttons[0]).toBe('ok');
  });
  it('keeps valid choices and drops the rest', () => {
    const m = cleanPadMap({ buttons: { 0: 'cancel', 1: 'key:KeyQ', 2: 'pad', 3: 'key:Nope', 6: 'none', 99: 'ok' } });
    expect(m.buttons[0]).toBe('cancel');
    expect(m.buttons[1]).toBe('key:KeyQ');
    expect(m.buttons[2]).toBe(DEFAULT_PAD_MAP[2]);
    expect(m.buttons[3]).toBe(DEFAULT_PAD_MAP[3]);
    expect(m.buttons[6]).toBe('none');
    expect(m.buttons[99]).toBeUndefined();
  });
  it('has a choice for every settable button', () => {
    for (const { index } of PAD_BUTTONS) expect(cleanPadMap(null).buttons[index]).toBeDefined();
  });
});

describe('heldFrom', () => {
  const map = cleanPadMap(null);
  it('moves with the D-pad and the left stick', () => {
    expect([...heldFrom([pad([12, 15])], map)].sort()).toEqual(['right', 'up']);
    expect([...heldFrom([pad([], [-0.9, 0.7])], map)].sort()).toEqual(['down', 'left']);
    expect(heldFrom([pad([], [0.3, -0.3])], map).size).toBe(0);
  });
  it('presses what each button is set to', () => {
    expect([...heldFrom([pad([0, 4])], map)].sort()).toEqual(['ok', 'pageup']);
    const custom = cleanPadMap({ buttons: { 0: 'key:KeyA', 7: 'dash' } });
    expect([...heldFrom([pad([0], [0, 0], { 7: 0.8 })], custom)].sort()).toEqual(['dash', 'key:KeyA']);
  });
  it('ignores buttons set to nothing, and lightly pulled triggers', () => {
    expect(heldFrom([pad([6, 10], [0, 0], { 7: 0.2 })], map).size).toBe(0);
  });
  it('combines every controller', () => {
    expect([...heldFrom([pad([0]), null, pad([1])], map)].sort()).toEqual(['cancel', 'ok']);
  });
  it('lists the buttons down for the dialog', () => {
    expect([...pressedButtons([pad([3, 9])])].sort()).toEqual([3, 9]);
  });
});

describe('usablePads', () => {
  const info = (index: number, mapping: string, down: number[] = [], axes: number[] = [0, 0]): PadInfo => ({ ...pad(down, axes), index, mapping });
  it('takes a standard controller at once, and any other once a button is pressed', () => {
    const inUse = new Set<number>();
    const rested = new Set<number>();
    expect(usablePads([info(0, 'standard')], inUse, rested)).toHaveLength(1);
    expect(usablePads([info(1, '')], inUse, rested)).toHaveLength(0);
    expect(usablePads([info(1, '', [2])], inUse, rested)).toHaveLength(1);
    // ...and it stays in use after the button is let go.
    expect(usablePads([info(1, '')], inUse, rested)).toHaveLength(1);
    // Gone and back: it starts over.
    usablePads([], inUse, rested);
    expect(usablePads([info(1, '')], inUse, rested)).toHaveLength(0);
  });
  it('ignores a stick until it has been seen at rest', () => {
    const inUse = new Set<number>();
    const rested = new Set<number>();
    const map = cleanPadMap(null);
    // A throttle resting at one end: no direction held.
    expect(heldFrom(usablePads([info(0, 'standard', [], [-1, 1])], inUse, rested), map).size).toBe(0);
    // Its buttons still work.
    expect([...heldFrom(usablePads([info(0, 'standard', [0], [-1, 1])], inUse, rested), map)]).toEqual(['ok']);
    // A real stick: centred once, then read.
    usablePads([info(0, 'standard', [], [0.1, 0])], inUse, rested);
    expect([...heldFrom(usablePads([info(0, 'standard', [], [-1, 0])], inUse, rested), map)]).toEqual(['left']);
  });
  it('skips empty slots and disconnected controllers', () => {
    expect(usablePads([null, { ...info(0, 'standard'), connected: false }], new Set(), new Set())).toHaveLength(0);
  });
});

describe('padChoices', () => {
  it('offers nothing, the game buttons and the keys the game reads', () => {
    const all = padChoices(undefined, KEYBOARD_KEYS.keys());
    expect(all[0]).toBe('none');
    expect(all).toContain('ok');
    expect(all).toContain('key:KeyZ');
    expect(all).not.toContain('pad');
    const some = padChoices(['KeyZ'], KEYBOARD_KEYS.keys(), 'key:KeyQ');
    expect(some.filter((d) => d.startsWith('key:'))).toEqual(['key:KeyQ', 'key:KeyZ']);
  });
});

describe('hideGamepads', () => {
  it('shows the page no controllers and keeps the real ones for the app', () => {
    const real = [{ id: 'Xbox Wireless Controller', connected: true }];
    class FakeNavigator {
      getGamepads() {
        return real;
      }
    }
    const listeners: string[] = [];
    const nav = new FakeNavigator();
    const win = { Navigator: FakeNavigator, navigator: nav, addEventListener: (t: string) => listeners.push(t) } as unknown as Window;
    const read = hideGamepads(win);
    expect((nav as unknown as Navigator).getGamepads()).toEqual([]);
    expect(new FakeNavigator().getGamepads()).toEqual([]);
    expect(read()).toBe(real);
    expect(listeners).toEqual(['gamepadconnected', 'gamepaddisconnected']);
  });
});
