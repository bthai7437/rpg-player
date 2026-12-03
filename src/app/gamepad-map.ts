/**
 * Game controllers (Bluetooth Xbox, PlayStation, MFi and other pads): which
 * controller button does what, the saved choices, and turning a controller's
 * state into the game buttons held. No page access here, so the tests can load it.
 *
 * Buttons are numbered as in the Gamepad API's "standard" layout, which
 * browsers use for all the usual controllers. The D-pad and the left stick
 * always move; the other buttons can each be given any game button or
 * keyboard key, as the touch controls can.
 */
import { GAME_BUTTONS, isDoes, nameOf, type Does, type GameButton } from './touch-layout';

/** A controller button the player can set: its number in the standard layout, and its names on Xbox and PlayStation pads. */
export interface PadButton {
  index: number;
  label: string;
}

export const PAD_BUTTONS: readonly PadButton[] = [
  { index: 0, label: 'A / Cross (bottom)' },
  { index: 1, label: 'B / Circle (right)' },
  { index: 2, label: 'X / Square (left)' },
  { index: 3, label: 'Y / Triangle (top)' },
  { index: 4, label: 'LB / L1' },
  { index: 5, label: 'RB / R1' },
  { index: 6, label: 'LT / L2' },
  { index: 7, label: 'RT / R2' },
  { index: 8, label: 'Select / Share' },
  { index: 9, label: 'Start / Options' },
  { index: 10, label: 'Left stick press' },
  { index: 11, label: 'Right stick press' },
];

/** What a controller button does: what a touch button can (except be the pad), or nothing. */
export type PadDoes = Exclude<Does, 'pad'> | 'none';

/** What is saved: one choice per button number. */
export interface GamepadMap {
  v: 1;
  buttons: Record<number, PadDoes>;
}

/** As RPG Maker MV and MZ set a controller up themselves. */
export const DEFAULT_PAD_MAP: Readonly<Record<number, PadDoes>> = {
  0: 'ok',
  1: 'cancel',
  2: 'dash',
  3: 'menu',
  4: 'pageup',
  5: 'pagedown',
  6: 'none',
  7: 'none',
  8: 'menu',
  9: 'menu',
  10: 'none',
  11: 'none',
};

/** The D-pad's buttons in the standard layout. */
const DPAD: ReadonlyArray<readonly [number, GameButton]> = [
  [12, 'up'],
  [13, 'down'],
  [14, 'left'],
  [15, 'right'],
];
/** How far a stick must lean (0 to 1) to count as a press. */
export const STICK_DEADZONE = 0.5;
/** How far an analog trigger must be pulled (0 to 1) to count as a press. */
const TRIGGER_PRESS = 0.5;

export const isPadDoes = (v: unknown): v is PadDoes => v === 'none' || (isDoes(v) && v !== 'pad');

/** A saved map, checked: unknown buttons and choices are dropped, missing ones take the default. */
export function cleanPadMap(raw: unknown): GamepadMap {
  const buttons: Record<number, PadDoes> = { ...DEFAULT_PAD_MAP };
  const saved = (raw as { buttons?: unknown } | null | undefined)?.buttons;
  if (saved && typeof saved === 'object') {
    for (const { index } of PAD_BUTTONS) {
      const v = (saved as Record<string, unknown>)[index];
      if (isPadDoes(v)) buttons[index] = v;
    }
  }
  return { v: 1, buttons };
}

/** What a choice is called in the list. */
export function padDoesName(does: PadDoes): string {
  return does === 'none' ? 'Nothing' : nameOf(does);
}

/** The choices for a controller button, given the keys the game reads (all when left out). */
export function padChoices(readableKeys: readonly string[] | undefined, allKeys: Iterable<string>, current?: PadDoes): PadDoes[] {
  const keys = [...allKeys].filter((k) => !readableKeys || readableKeys.includes(k) || current === `key:${k}`);
  return ['none', ...GAME_BUTTONS, ...keys.map((k) => `key:${k}` as const)];
}

/** The bits of a Gamepad this reads (so the tests can make their own). */
export interface PadState {
  buttons: ReadonlyArray<{ pressed: boolean; value: number }>;
  axes: readonly number[];
}

const down = (pad: PadState, i: number) => {
  const b = pad.buttons[i];
  return !!b && (b.pressed || b.value >= TRIGGER_PRESS);
};

/** Which controller buttons are down (by number), over every controller connected. */
export function pressedButtons(pads: ReadonlyArray<PadState | null>): Set<number> {
  const out = new Set<number>();
  for (const pad of pads) {
    if (!pad) continue;
    for (let i = 0; i < pad.buttons.length; i++) if (down(pad, i)) out.add(i);
  }
  return out;
}

/** What the controllers hold down now: directions from the D-pad and left stick, the rest by the map. */
export function heldFrom(pads: ReadonlyArray<PadState | null>, map: GamepadMap): Set<Exclude<Does, 'pad'>> {
  const held = new Set<Exclude<Does, 'pad'>>();
  for (const pad of pads) {
    if (!pad) continue;
    for (const [i, dir] of DPAD) if (down(pad, i)) held.add(dir);
    const x = pad.axes[0] ?? 0;
    const y = pad.axes[1] ?? 0;
    if (x <= -STICK_DEADZONE) held.add('left');
    if (x >= STICK_DEADZONE) held.add('right');
    if (y <= -STICK_DEADZONE) held.add('up');
    if (y >= STICK_DEADZONE) held.add('down');
    for (const { index } of PAD_BUTTONS) {
      const does = map.buttons[index];
      if (does && does !== 'none' && down(pad, index)) held.add(does);
    }
  }
  return held;
}

/** The bits of a Gamepad that usablePads reads. */
export interface PadInfo extends PadState {
  index: number;
  mapping?: string;
  connected?: boolean;
}

/**
 * The controllers to read, out of everything the browser lists. Browsers also
 * list devices that aren't game controllers (some headsets, pedals, throttles):
 *  - One with the standard button layout counts at once. Any other counts once
 *    one of its buttons has been pressed, so a device with no buttons to press
 *    never hides the touch controls.
 *  - A stick is read only after it has been seen at rest, so a device whose
 *    "stick" sits at one end (a throttle) doesn't hold a direction down for ever.
 *    Until then it reads as centred.
 * `inUse` and `rested` remember this between calls, by controller number.
 */
export function usablePads(all: ReadonlyArray<PadInfo | null>, inUse: Set<number>, rested: Set<number>): PadState[] {
  const out: PadState[] = [];
  const seen = new Set<number>();
  for (const pad of all) {
    if (!pad || pad.connected === false) continue;
    seen.add(pad.index);
    if (!inUse.has(pad.index) && (pad.mapping === 'standard' || pad.buttons.some((b) => b.pressed))) inUse.add(pad.index);
    if (!inUse.has(pad.index)) continue;
    if (!rested.has(pad.index) && Math.abs(pad.axes[0] ?? 0) < STICK_DEADZONE && Math.abs(pad.axes[1] ?? 0) < STICK_DEADZONE) rested.add(pad.index);
    out.push(rested.has(pad.index) ? pad : { buttons: pad.buttons, axes: [] });
  }
  // A controller that went away starts over when it (or another with its number) comes back.
  for (const i of [...inUse]) if (!seen.has(i)) inUse.delete(i);
  for (const i of [...rested]) if (!seen.has(i)) rested.delete(i);
  return out;
}
