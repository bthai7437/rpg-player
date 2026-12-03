/**
 * Keyboard keys an on-screen button can press, for games that use more keys
 * than the usual ones: a plugin's quest log on a letter key, a 2003 game's
 * number keys, EasyRPG's fast forward on F. By KeyboardEvent.code: the
 * event's key, its keyCode (older games and engines read that), and the
 * label on the button. No imports, so every game page can share it.
 */
export type KeyInfo = readonly [key: string, keyCode: number, label: string];

export const KEYBOARD_KEYS: ReadonlyMap<string, KeyInfo> = (() => {
  const keys = new Map<string, KeyInfo>([
    ['Space', [' ', 32, 'Space']],
    ['Enter', ['Enter', 13, 'Enter']],
    ['Escape', ['Escape', 27, 'Esc']],
    ['ShiftLeft', ['Shift', 16, 'Shift']],
    ['ControlLeft', ['Control', 17, 'Ctrl']],
    ['AltLeft', ['Alt', 18, 'Alt']],
    ['Tab', ['Tab', 9, 'Tab']],
  ]);
  for (let i = 0; i < 26; i++) {
    const c = String.fromCharCode(65 + i);
    keys.set(`Key${c}`, [c.toLowerCase(), 65 + i, c]);
  }
  for (let i = 0; i < 10; i++) keys.set(`Digit${i}`, [String(i), 48 + i, String(i)]);
  return keys;
})();
