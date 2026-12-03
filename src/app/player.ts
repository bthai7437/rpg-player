/** The game screen: the game in a full-screen frame, with a small menu button on top. */
import type { ShimApi } from '../runtime/mvmz';
import { pcServesRgss, rgssPageUrl } from '../runtime/rgss/launch';
import { blockNativeZoom } from '../runtime/zoom-guard';
import { AUTOSAVE_AREA, AUTOSAVE_KEY, makeAutosave } from '../shared/autosave';
import { getGame, getMeta, putMeta, putSave } from '../shared/db';
import { isRgss, type GameRecord } from '../shared/types';
import { actionSheet, alertDialog, anyModalOpen, dismissModals, toast } from './dialogs';
import { h, icon, isIOS } from './dom';
import { controllerDialog, startGamepads, type GamepadInput } from './gamepad';
import { createPinchZoom, type PinchZoom } from './pinch-zoom';
import { navigate } from './router';
import { onMissingFile, serviceWorkerReady, setUpdatePromptSuppressed } from './sw-client';
import { createTouchControls, disposeTouchControls, editTouchControls, followMenuButton, isEditingTouchControls, type TouchLayout } from './touch-controls';

interface GameMessage {
  source: 'rpgp-game';
  gameId: string;
  type: 'started' | 'loaded' | 'exit' | 'error' | 'save-error' | 'open-url' | 'missing';
  message?: string;
  url?: string;
  /** For "missing": a file the game asked for that isn't there (2000/2003 games report these themselves). */
  path?: string;
  source_?: string;
  line?: number;
}

export function playerView(root: HTMLElement, [gameId]: string[]): () => void {
  document.body.classList.add('playing');
  // No browser zoom while playing; pinch zoom (an option in the game menu) zooms just the game.
  const unblockZoom = blockNativeZoom(document);
  setUpdatePromptSuppressed(true);
  const stage = h('div', { class: 'player' }, h('div', { class: 'player-loading' }, 'Loading…'));
  root.append(stage);

  let disposed = false;
  let frame: HTMLIFrameElement | null = null;
  let controls: HTMLElement | null = null;
  /** Where the touch controls go: this game's own layout, else the one last adjusted in any game. */
  let touchLayout: TouchLayout | null = null;
  let zoom: PinchZoom | null = null;
  let stopWatchingZoom = () => {};
  let stopMenuButton = () => {};
  let gamepad: GamepadInput | null = null;
  /** The touch controls were hidden because a controller connected; they come back when it goes. */
  let padHidControls = false;
  let wakeLock: WakeLockSentinel | null = null;
  const errors: string[] = [];
  const missing: string[] = [];
  let errorToastShown = false;
  let lastSaveErrorToast = 0;

  const api = (): ShimApi | undefined => {
    try {
      return (frame?.contentWindow as (Window & { __RPGP_API__?: ShimApi }) | null)?.__RPGP_API__;
    } catch {
      return undefined;
    }
  };

  const showProblems = () => {
    const items = [...errors.map((e) => `Error: ${e}`), ...missing.map((m) => `Missing file: ${m}`)];
    void alertDialog(
      'Problems in this game',
      h('ul', { class: 'notes mono' }, ...items.slice(-30).map((t) => h('li', null, t))),
    );
  };

  const onMessage = (e: MessageEvent<GameMessage>) => {
    if (e.origin !== location.origin || e.data?.source !== 'rpgp-game' || e.data.gameId !== gameId) return;
    const m = e.data;
    if (m.type === 'exit') {
      navigate('/', true);
    } else if (m.type === 'open-url') {
      offerLink(m.url ?? '');
    } else if (m.type === 'missing') {
      if (m.path && !missing.includes(m.path)) missing.push(m.path);
    } else if (m.type === 'save-error') {
      // Always shown (at most every 20 seconds): a save that didn't land must not go unnoticed
      // because the game reported some other error earlier.
      errors.push(`Saving failed: ${m.message ?? 'Unknown error'}`);
      const now = Date.now();
      if (now - lastSaveErrorToast > 20_000) {
        lastSaveErrorToast = now;
        toast(`Saving failed: ${m.message ?? 'Unknown error'}`, { error: true, action: { label: 'Details', onClick: showProblems } });
      }
    } else if (m.type === 'error') {
      errors.push(m.message ?? 'Unknown error');
      if (!errorToastShown) {
        errorToastShown = true;
        toast('The game reported an error.', { error: true, action: { label: 'Details', onClick: showProblems } });
      }
    }
  };
  window.addEventListener('message', onMessage);

  /** Games may link to a web page (a store page, the author's site). Show it; the player decides. */
  const offerLink = (raw: string) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
    void alertDialog(
      'The game wants to open a web page',
      h(
        'div',
        null,
        h('p', { class: 'mono small' }, url.href),
        h('p', null, h('a', { class: 'btn primary', href: url.href, target: '_blank', rel: 'noopener noreferrer' }, 'Open in browser')),
      ),
    );
  };
  const offMissing = onMissingFile((d) => {
    if (d.gameId === gameId && !missing.includes(d.path)) missing.push(d.path);
  });

  const lockScreen = async () => {
    try {
      if (document.visibilityState === 'visible' && 'wakeLock' in navigator) {
        const lock = await navigator.wakeLock.request('screen');
        // Left the game while the browser was answering: let the screen sleep again.
        if (disposed) void lock.release().catch(() => {});
        else {
          void wakeLock?.release().catch(() => {});
          wakeLock = lock;
        }
      }
    } catch {
      // not allowed right now; fine
    }
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible' && !disposed) void lockScreen();
  };
  document.addEventListener('visibilitychange', onVisible);

  void (async () => {
    const game = await getGame(gameId);
    if (disposed) return;
    if (!game) {
      stage.replaceChildren(
        h('div', { class: 'player-loading' }, h('p', null, 'This game is not on this device.'), h('button', { class: 'btn primary', onClick: () => navigate('/', true) }, 'Back to library')),
      );
      return;
    }
    if (isRgss(game.engine)) {
      // XP, VX and VX Ace games have their own page (the app keeps a copy for offline use).
      stage.replaceChildren(h('div', { class: 'player-loading' }, 'Opening the game…'));
      if (await pcServesRgss()) {
        if (!disposed) location.replace(rgssPageUrl(game.id));
        return;
      }
      if (disposed) return;
      stage.replaceChildren(
        h(
          'div',
          { class: 'player-loading' },
          h('p', null, "The page for RPG Maker XP, VX and VX Ace games didn't open."),
          h('p', { class: 'small' }, 'Check that this device is online (or, at home, that RPG Player is running on the PC), then try again. Once it has opened, these games play offline too.'),
          h('button', { class: 'btn primary', onClick: () => location.reload() }, 'Try again'),
          h('button', { class: 'btn secondary', onClick: () => navigate('/', true) }, 'Back to library'),
        ),
      );
      return;
    }
    const swProblem = await serviceWorkerReady();
    if (disposed) return;
    if (swProblem) {
      stage.replaceChildren(
        h(
          'div',
          { class: 'player-loading' },
          h('p', null, swProblem),
          h('p', { class: 'small' }, 'Use the app on your Home Screen, or a normal (not private) Safari, Chrome, Edge or Firefox window.'),
          h('button', { class: 'btn primary', onClick: () => navigate('/', true) }, 'Back to library'),
        ),
      );
      return;
    }
    document.title = game.title;
    frame = h('iframe', {
      class: 'game-frame',
      src: `/play/${game.id}/${game.entry.split('/').map(encodeURIComponent).join('/')}`,
      title: game.title,
      allow: 'autoplay; fullscreen; gamepad; screen-wake-lock',
      // No "allow-top-navigation" or "allow-popups": the game can't send this window to
      // another site or open one, the two ways left to carry data out past its
      // Content Security Policy. Not a wall (games share the app's address and can
      // reach this window), but it stops the direct routes.
      sandbox: 'allow-scripts allow-same-origin allow-modals allow-pointer-lock allow-orientation-lock',
    });
    const menuBtn = h('button', { class: 'player-menu-btn', 'aria-label': 'Game menu', onClick: () => openMenu(game) }, icon('menu', 24));
    stage.replaceChildren(frame, menuBtn);
    const pad = startGamepads(api, { onConnected: controllerConnected });
    gamepad = pad;
    const pinch = createPinchZoom(frame);
    zoom = pinch;
    // Two fingers tapping the game open the game menu, unless a menu or message is already up.
    pinch.twoFingerTap = () => {
      if (!disposed && !anyModalOpen() && !(controls && isEditingTouchControls(controls))) openMenu(game);
    };
    frame.addEventListener('load', () => {
      if (disposed) return;
      frame?.contentWindow?.focus();
      // A new page in the frame (or the game restarted): start unzoomed, and watch its touches.
      stopWatchingZoom();
      pinch.reset();
      try {
        const win = frame?.contentWindow;
        if (win) stopWatchingZoom = pinch.watch(win);
      } catch {
        // not a game page
      }
    });
    pinch.enabled = (await getMeta<boolean>('pinch-zoom')) ?? false;
    // On unless the player hid them for this game (the game menu's "Hide touch controls"),
    // or a controller is in use.
    const showControls = (await getMeta<boolean>(`controls:${game.id}`)) ?? true;
    touchLayout = (await getMeta<TouchLayout>(`touch-layout:${game.id}`)) ?? (await getMeta<TouchLayout>('touch-layout')) ?? null;
    if (disposed) return;
    if (showControls && pad.connected) padHidControls = true;
    else if (showControls) toggleControls(true);
    // The menu button goes where it was moved to in "Adjust touch controls".
    stopMenuButton = followMenuButton(menuBtn, () => touchLayout);
    void lockScreen();
  })();

  function toggleControls(on: boolean) {
    if (on && !controls) {
      controls = createTouchControls(api, {
        layout: touchLayout,
        menuButton: stage.querySelector<HTMLElement>('.player-menu-btn') ?? undefined,
        onSave: (layout) => {
          // Kept for this game, and as the starting point for games not adjusted yet.
          touchLayout = layout;
          void putMeta(`touch-layout:${gameId}`, layout);
          void putMeta('touch-layout', layout);
        },
      });
      stage.appendChild(controls);
    } else if (!on && controls) {
      disposeTouchControls(controls);
      controls.remove();
      controls = null;
    }
  }

  /** With a controller in use the touch controls only get in the way: they hide until it goes. */
  function controllerConnected(on: boolean) {
    // Not while the player is adjusting them: hiding them would throw the changes away.
    if (on && controls && isEditingTouchControls(controls)) return;
    if (on && controls) {
      toggleControls(false);
      padHidControls = true;
      toast('Controller connected. The touch controls are hidden while it is connected.');
    } else if (!on && padHidControls) {
      padHidControls = false;
      toggleControls(true);
      toast('Controller disconnected. The touch controls are back.');
    }
  }

  function openMenu(game: GameRecord) {
    const actions = [
      { label: 'Back to library', icon: 'back', onClick: () => navigate('/', true) },
      {
        label: controls ? 'Hide touch controls' : 'Show touch controls',
        icon: 'gamepad',
        onClick: () => {
          padHidControls = false;
          toggleControls(!controls);
          void putMeta(`controls:${game.id}`, !!controls);
        },
      },
      {
        label: 'Adjust touch controls',
        icon: 'move',
        onClick: () => {
          if (!controls) {
            padHidControls = false;
            toggleControls(true);
            void putMeta(`controls:${game.id}`, true);
          }
          if (controls) editTouchControls(controls);
        },
      },
      {
        label: zoom?.enabled ? 'Turn off pinch zoom' : 'Turn on pinch zoom',
        icon: 'zoom',
        onClick: () => {
          if (!zoom) return;
          zoom.enabled = !zoom.enabled;
          void putMeta('pinch-zoom', zoom.enabled);
          toast(zoom.enabled ? 'Pinch zoom is on: spread two fingers on the game to zoom in, pinch them to zoom out.' : 'Pinch zoom is off.');
        },
      },
      { label: 'Controller buttons', icon: 'gamepad', onClick: () => void controllerDialog(api()?.keys) },
      ...(zoom?.zoomed ? [{ label: 'Zoom back out', icon: 'zoom', onClick: () => zoom?.reset() }] : []),
      { label: 'Restart game', icon: 'reload', onClick: () => frame?.contentWindow?.location.reload() },
    ];
    if (!isIOS && document.fullscreenEnabled) {
      actions.push({
        label: document.fullscreenElement ? 'Exit full screen' : 'Full screen',
        icon: 'expand',
        onClick: () => {
          if (document.fullscreenElement) void document.exitFullscreen();
          else void stage.requestFullscreen().catch(() => {});
        },
      });
    }
    if (errors.length || missing.length) {
      actions.push({ label: `Problems (${errors.length + missing.length})`, icon: 'info', onClick: showProblems });
    }
    actionSheet(game.title, actions);
  }

  return () => {
    disposed = true;
    window.removeEventListener('message', onMessage);
    document.removeEventListener('visibilitychange', onVisible);
    offMissing();
    stopWatchingZoom();
    stopMenuButton();
    gamepad?.dispose();
    zoom?.dispose();
    unblockZoom();
    void wakeLock?.release().catch(() => {});
    // The game's menu or a message about it must not stay over the library.
    dismissModals();
    // Leaving the game: autosave it first (it does nothing at the title screen, or mid-event).
    try {
      const made = api()?.takeAutosave?.();
      if (made) void putSave(gameId, AUTOSAVE_AREA, AUTOSAVE_KEY, makeAutosave(String(made.json), Number(made.savedAt))).catch(() => {});
    } catch {
      // the game page is gone; its own autosave on leaving still ran
    }
    if (frame) frame.src = 'about:blank';
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    document.body.classList.remove('playing');
    document.title = 'RPG Player';
    setUpdatePromptSuppressed(false);
  };
}
