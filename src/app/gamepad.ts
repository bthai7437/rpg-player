/**
 * Game controllers while a game plays: reads every connected controller once
 * a frame and presses the game's buttons through the same ShimApi the touch
 * controls use, so it works the same in every kind of game. Also the
 * "Controller buttons" dialog, where the player picks what each button does.
 *
 * Browsers only show a controller to a page after one of its buttons is
 * pressed, so "connected" here means "connected and used".
 */
import { KEYBOARD_KEYS } from '../runtime/keys';
import type { ShimApi } from '../runtime/mvmz';
import { getMeta, putMeta } from '../shared/db';
import { alertDialog, anyModalOpen } from './dialogs';
import { h } from './dom';
import {
  DEFAULT_PAD_MAP,
  PAD_BUTTONS,
  cleanPadMap,
  heldFrom,
  isPadDoes,
  padChoices,
  padDoesName,
  pressedButtons,
  usablePads,
  type GamepadMap,
  type PadDoes,
} from './gamepad-map';
import type { Does, GameButton } from './touch-layout';

const META_KEY = 'gamepad-map';
type Reader = () => ReadonlyArray<Gamepad | null>;
const browserReader: Reader = () => {
  try {
    return navigator.getGamepads?.() ?? [];
  } catch {
    return [];
  }
};

/** The map in use on this page; the dialog changes it in place. */
let current: GamepadMap = cleanPadMap(null);
let loaded: Promise<void> | null = null;
const loadMap = () =>
  (loaded ??= getMeta<GamepadMap>(META_KEY)
    .then((m) => {
      current = cleanPadMap(m);
    })
    .catch(() => {}));

export interface GamepadInput {
  /** Whether a controller is connected (and has been used). */
  readonly connected: boolean;
  dispose(): void;
}

export interface GamepadOptions {
  /** How to read the controllers, when the page hid them from itself (gamepads-off.ts). */
  read?: Reader;
  /** Called when the first controller connects (true) and the last one goes (false). */
  onConnected?: (connected: boolean) => void;
}

/** Starts reading controllers for a game. Nothing reaches the game until it has started (its "Tap to start"). */
export function startGamepads(api: () => ShimApi | undefined, options: GamepadOptions = {}): GamepadInput {
  const read = options.read ?? browserReader;
  void loadMap();
  let connected = false;
  let frame = 0;
  /** What has been pressed in the game and not yet let go. */
  const sent = new Set<Exclude<Does, 'pad'>>();
  const fire = (does: Exclude<Does, 'pad'>, down: boolean) => {
    const game = api();
    if (!game) return;
    if (does.startsWith('key:')) game.key?.(does.slice(4), down);
    else game.press(does as GameButton, down);
  };
  const releaseAll = () => {
    for (const d of sent) fire(d, false);
    sent.clear();
  };

  /** Which controllers are in use, and whose stick has been seen at rest (see usablePads). */
  const inUse = new Set<number>();
  const rested = new Set<number>();

  const tick = () => {
    frame = requestAnimationFrame(tick);
    const pads = usablePads(read(), inUse, rested);
    const now = pads.length > 0;
    if (now !== connected) {
      connected = now;
      if (!now) releaseAll();
      options.onConnected?.(now);
    }
    if (!now) return;
    // Nothing reaches the game while a menu or dialog is open over it: the press
    // that finds a button in "Controller buttons" must not also press it in the game.
    const held = api()?.started() && !anyModalOpen() ? heldFrom(pads, current) : new Set<Exclude<Does, 'pad'>>();
    for (const d of [...sent]) {
      if (!held.has(d)) {
        sent.delete(d);
        fire(d, false);
      }
    }
    for (const d of held) {
      if (!sent.has(d)) {
        sent.add(d);
        fire(d, true);
      }
    }
  };
  frame = requestAnimationFrame(tick);
  // Nothing stays held while the app is in the background.
  const onHidden = () => {
    if (document.visibilityState === 'hidden') releaseAll();
  };
  document.addEventListener('visibilitychange', onHidden);

  return {
    get connected() {
      return connected;
    },
    dispose() {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', onHidden);
      releaseAll();
    },
  };
}

/**
 * The "Controller buttons" dialog: a list per button. Pressing a button on the
 * controller lights up its row. In a game, `keys` limits the keyboard keys to
 * those it reads (XP, VX and VX Ace read only some).
 */
export async function controllerDialog(keys?: readonly string[], read: Reader = browserReader): Promise<void> {
  await loadMap();
  const rows = new Map<number, HTMLElement>();
  const selects = new Map<number, HTMLSelectElement>();
  const save = () => void putMeta(META_KEY, current).catch(() => {});
  const fill = (index: number) => {
    const sel = selects.get(index)!;
    const value = current.buttons[index] ?? 'none';
    sel.replaceChildren(...padChoices(keys, KEYBOARD_KEYS.keys(), value).map((d) => h('option', { value: d }, padDoesName(d))));
    sel.value = value;
  };
  const list = h(
    'div',
    { class: 'pad-map' },
    ...PAD_BUTTONS.map(({ index, label }) => {
      const sel = h('select', { 'aria-label': label });
      sel.addEventListener('change', () => {
        const v = sel.value;
        if (!isPadDoes(v)) return;
        current = { v: 1, buttons: { ...current.buttons, [index]: v as PadDoes } };
        save();
      });
      selects.set(index, sel);
      const row = h('label', { class: 'pad-row' }, h('span', null, label), sel);
      rows.set(index, row);
      return row;
    }),
  );
  for (const { index } of PAD_BUTTONS) fill(index);
  const status = h('p', { class: 'small' }, '');
  const reset = h(
    'button',
    {
      class: 'btn secondary',
      onClick: () => {
        current = { v: 1, buttons: { ...DEFAULT_PAD_MAP } };
        for (const { index } of PAD_BUTTONS) fill(index);
        save();
      },
    },
    'Reset to standard',
  );
  const body = h(
    'div',
    null,
    h('p', { class: 'small' }, 'The D-pad and left stick move. Choose what the other buttons do; it applies to every game. Press a button on the controller to find it in the list.'),
    status,
    list,
    h('div', { class: 'dialog-buttons' }, reset),
  );
  // Light up the rows of the buttons held, while the dialog is open.
  let frame = 0;
  const poll = () => {
    if (!body.isConnected && frame) return;
    frame = requestAnimationFrame(poll);
    const pads = [...read()].filter((p): p is Gamepad => !!p);
    status.textContent = pads.length ? `Connected: ${pads.map((p) => p.id.replace(/\s*\(.*$/, '') || 'controller').join(', ')}` : 'No controller found yet. Connect one in the Bluetooth settings, then press any button on it.';
    const pressed = pressedButtons(pads);
    for (const [i, row] of rows) row.classList.toggle('on', pressed.has(i));
  };
  poll();
  await alertDialog('Controller buttons', body, 'Done');
  cancelAnimationFrame(frame);
}
