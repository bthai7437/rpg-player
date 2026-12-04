/**
 * Settings > Link a device: showing or typing the code, checking the number,
 * then choosing what to sync.
 */
import { ENGINE_LABELS } from '../../shared/types';
import { alertDialog, modal, toast, type Modal } from '../dialogs';
import { formatBytes, h } from '../dom';
import { deviceName, hostLink, joinLink, type Link } from './peer';
import { iceInfo, LinkError, newCode, readCode, showCode } from './signal';
import { makePlan, runSync, serveLink, sweepIncoming, type Choices, type GameInfo, type Plan, type Status } from './sync';

/** The Settings section. */
export function linkSection(): HTMLElement {
  return h(
    'section',
    null,
    h('h2', null, 'Link a device'),
    h(
      'p',
      { class: 'small' },
      'Copy saves, settings and games straight to your other phone, tablet or computer. One device shows a code, you type it on the other. Both need the app open. On the same Wi-Fi, nothing leaves your home.',
    ),
    h(
      'div',
      { class: 'buttons' },
      h('button', { class: 'btn primary', onClick: () => void start('show') }, 'Show a code'),
      h('button', { class: 'btn secondary', onClick: () => void start('enter') }, 'Enter a code'),
    ),
  );
}

let active: Link | null = null;

function isAbort(e: unknown): boolean {
  return (e as DOMException)?.name === 'AbortError';
}

async function start(mode: 'show' | 'enter'): Promise<void> {
  if (active && !active.closed) {
    toast('Already linked to a device.');
    return;
  }
  const ice = await iceInfo().catch((e) => {
    void alertDialog("Couldn't link", (e as Error).message);
    return null;
  });
  if (!ice) return;
  if (!ice.ready) {
    await alertDialog("Couldn't link", "Linking devices isn't set up on this site yet.");
    return;
  }
  void sweepIncoming();
  const abort = new AbortController();
  const opts = { iceServers: ice.iceServers, name: deviceName(), signal: abort.signal };
  let link: Link;
  try {
    link = mode === 'show' ? await showCodeStep(opts, abort) : await enterCodeStep(opts, abort);
  } catch (e) {
    if (!isAbort(e)) await alertDialog("Couldn't link", (e as Error).message);
    return;
  }
  active = link;
  const ok = await checkStep(link);
  if (!ok) {
    link.close();
    active = null;
    return;
  }
  await linkedStep(link);
  link.close();
  active = null;
}

function showCodeStep(opts: Parameters<typeof hostLink>[0], abort: AbortController): Promise<Link> {
  const m = modal('dialog');
  const code = h('div', { class: 'link-code' }, '…');
  const wait = h('p', { class: 'small' }, 'Getting a code…');
  m.panel.append(
    h('h2', null, 'Link a device'),
    h('p', null, 'On your other device, open Settings, tap "Enter a code" and type:'),
    code,
    wait,
    h('div', { class: 'dialog-buttons' }, h('button', { class: 'btn secondary', onClick: () => abort.abort() }, 'Cancel')),
  );
  return hostLink(opts, newCode, (c) => {
    code.textContent = showCode(c);
    wait.textContent = 'Waiting for the other device… The code works for 10 minutes.';
  }).finally(() => m.close());
}

function enterCodeStep(opts: Parameters<typeof joinLink>[0], abort: AbortController): Promise<Link> {
  return new Promise((resolve, reject) => {
    const m = modal('dialog');
    const input = h('input', { class: 'link-input', type: 'text', inputmode: 'numeric', autocomplete: 'off', maxlength: '7', placeholder: '000 000', 'aria-label': 'Code' });
    const error = h('p', { class: 'small error-text' });
    const go = h('button', { class: 'btn primary' }, 'Link');
    const cancel = () => {
      abort.abort();
      m.close();
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    const submit = async () => {
      const code = readCode(input.value);
      if (!code) {
        error.textContent = 'Type the 6 numbers shown on the other device.';
        return;
      }
      error.textContent = '';
      go.disabled = true;
      input.disabled = true;
      go.textContent = 'Linking…';
      try {
        const link = await joinLink(opts, code);
        m.close();
        resolve(link);
      } catch (e) {
        if (isAbort(e)) return;
        error.textContent = e instanceof LinkError ? e.message : `Something went wrong: ${(e as Error).message}`;
        go.disabled = false;
        input.disabled = false;
        go.textContent = 'Link';
      }
    };
    go.addEventListener('click', () => void submit());
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void submit();
    });
    m.panel.append(
      h('h2', null, 'Enter the code'),
      h('p', null, 'Type the code shown on your other device.'),
      input,
      error,
      h('div', { class: 'dialog-buttons' }, h('button', { class: 'btn secondary', onClick: cancel }, 'Cancel'), go),
    );
    setTimeout(() => input.focus(), 50);
  });
}

/** Both devices show the same number; the person confirms on each. */
function checkStep(link: Link): Promise<boolean> {
  return new Promise((resolve) => {
    const m = modal('dialog');
    let mine: boolean | null = null;
    let theirs: boolean | null = null;
    const note = h('p', { class: 'small' });
    const buttons = h('div', { class: 'dialog-buttons' });
    const finish = (ok: boolean, message?: string) => {
      stopTell();
      stopClose();
      m.close();
      if (message) void alertDialog('Not linked', message);
      resolve(ok);
    };
    const check = () => {
      if (theirs === false) return finish(false, `The ${link.otherName} said the numbers don't match, so nothing was shared. Try again with a new code.`);
      if (mine && theirs) finish(true);
    };
    const stopTell = link.onTell((msg) => {
      if (msg.kind === 'confirm') {
        theirs = !!msg.ok;
        check();
      }
    });
    const stopClose = link.onClose(() => finish(false, 'The other device disconnected.'));
    const answer = (ok: boolean) => {
      mine = ok;
      link.tell({ kind: 'confirm', ok });
      if (!ok) return finish(false);
      buttons.replaceChildren();
      note.textContent = `Now confirm on the ${link.otherName}.`;
      check();
    };
    buttons.append(
      h('button', { class: 'btn secondary', onClick: () => answer(false) }, "It doesn't match"),
      h('button', { class: 'btn primary', onClick: () => answer(true) }, 'It matches'),
    );
    m.panel.append(
      h('h2', null, `Link with ${link.otherName}?`),
      h('p', null, 'Check that both devices show this number:'),
      h('div', { class: 'link-code' }, link.check),
      note,
      buttons,
    );
  });
}

// ---------------------------------------------------------------------------
// Linked: choosing what to sync

async function keepAwake(): Promise<() => void> {
  try {
    const lock = await (navigator as Navigator & { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen');
    return () => void lock?.release().catch(() => {});
  } catch {
    return () => {};
  }
}

function gameLine(g: GameInfo): string {
  return `${ENGINE_LABELS[g.engine] ?? g.engine}, ${formatBytes(g.sizeBytes)}`;
}

function linkedStep(link: Link): Promise<void> {
  return new Promise((resolve) => {
    const m: Modal = modal('dialog');
    m.panel.classList.add('link-panel');
    const body = h('div');
    const title = h('h2', null, `Linked to ${link.otherName}`);
    m.panel.append(title, body);

    let busy = false;
    let plan: Plan | null = null;
    // Progress of whatever this device is doing: its own sync, or one the other device started.
    let show: Status = () => {};
    const progress = h('p', { class: 'progress-text' });
    const fill = h('div', { class: 'progress-fill' });
    const bar = h('div', { class: 'progress-bar indeterminate' }, fill);
    const progressView = (heading: string) => {
      body.replaceChildren(h('p', null, heading), progress, bar, h('p', { class: 'small' }, 'Keep both devices open, with the screen on, until it finishes.'));
    };
    let lastTold = 0;
    const setProgress: Status = (text, fraction = null) => {
      progress.textContent = text;
      bar.classList.toggle('indeterminate', fraction === null || fraction === undefined);
      if (typeof fraction === 'number') fill.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
    };
    serveLink(link, (t, f) => show(t, f));

    const done = () => {
      stopClose();
      stopTell();
      m.close();
      resolve();
    };
    const stopClose = link.onClose(() => {
      if (!m.root.isConnected) return;
      done();
      void alertDialog('Link ended', 'The other device disconnected.');
    });

    // The other device started a sync: show its progress here.
    let releaseAwake = () => {};
    const stopTell = link.onTell(async (msg) => {
      if (msg.kind === 'begin') {
        busy = true;
        releaseAwake = await keepAwake();
        progressView(`Syncing with the ${link.otherName}…`);
        show = setProgress;
        setProgress('Starting…');
      } else if (msg.kind === 'status' && busy) {
        setProgress(String(msg.text ?? ''), typeof msg.fraction === 'number' ? msg.fraction : null);
      } else if (msg.kind === 'end') {
        busy = false;
        show = () => {};
        releaseAwake();
        await refresh([msg.ok ? `Sync with the ${link.otherName} finished.` : String(msg.error ?? 'The sync stopped.')]);
      }
    });

    const refresh = async (result: string[] = []) => {
      progressView('Comparing the two devices…');
      show = setProgress;
      try {
        plan = await makePlan(link, setProgress);
      } catch (e) {
        if (link.closed) return;
        body.replaceChildren(h('p', { class: 'error-text' }, (e as Error).message), h('div', { class: 'dialog-buttons' }, h('button', { class: 'btn secondary', onClick: done }, 'Close')));
        return;
      } finally {
        show = () => {};
      }
      if (!busy) render(result);
    };

    const render = (result: string[]) => {
      const p = plan!;
      const saves = h('input', { type: 'checkbox', checked: p.both.length > 0 || p.differ.length > 0 });
      const settings = h('input', { type: 'checkbox' });
      const here = p.onlyThere.map((g) => ({ g, box: h('input', { type: 'checkbox' }) }));
      const there = p.onlyHere.map((g) => ({ g, box: h('input', { type: 'checkbox' }) }));
      const mix = p.differ.map((d) => ({ d, box: h('input', { type: 'checkbox' }) }));
      const row = (box: HTMLInputElement, label: string, sub: string) => h('label', { class: 'link-row' }, box, h('span', null, h('span', null, label), h('span', { class: 'small' }, sub)));
      const syncBtn = h('button', { class: 'btn primary' }, 'Sync');
      const update = () => {
        syncBtn.disabled = !(saves.checked || settings.checked || here.some((x) => x.box.checked) || there.some((x) => x.box.checked));
      };
      const parts: Node[] = [];
      if (result.length) parts.push(h('div', { class: 'callout' }, ...result.map((l) => h('p', null, l))));
      parts.push(
        row(saves, 'Saves', p.both.length + p.differ.length ? `Keeps the newest of each save on both devices. Games on both: ${p.both.length}.` : 'No games are on both devices yet.'),
        row(settings, 'Settings', `Copies this device's touch controls, zoom and controller buttons to the ${link.otherName}.`),
      );
      if (here.length) {
        parts.push(h('h3', null, `Copy to this device`));
        for (const x of here) parts.push(row(x.box, x.g.title, gameLine(x.g)));
      }
      if (there.length) {
        parts.push(h('h3', null, `Copy to the ${link.otherName}`));
        for (const x of there) parts.push(row(x.box, x.g.title, gameLine(x.g)));
      }
      if (mix.length) {
        parts.push(
          h('h3', null, 'Different versions'),
          h('p', { class: 'small' }, "These games have the same name on both devices, but their files differ (another version or a mod). Their saves aren't synced unless you tick them. Saves from another version may not load."),
        );
        for (const x of mix) parts.push(row(x.box, x.d.local.title, 'Sync saves anyway'));
      }
      for (const el of [saves, settings, ...here.map((x) => x.box), ...there.map((x) => x.box), ...mix.map((x) => x.box)]) el.addEventListener('change', update);
      update();
      syncBtn.addEventListener('click', () =>
        void go({
          saves: saves.checked,
          settings: settings.checked,
          copyHere: here.filter((x) => x.box.checked).map((x) => x.g),
          copyThere: there.filter((x) => x.box.checked).map((x) => x.g),
          mixAnyway: saves.checked ? mix.filter((x) => x.box.checked).map((x) => x.d) : [],
        }),
      );
      parts.push(
        h('p', { class: 'small' }, 'Both devices can start a sync. Keep both open until it finishes.'),
        h('div', { class: 'dialog-buttons' }, h('button', { class: 'btn secondary', onClick: done }, 'Unlink'), syncBtn),
      );
      body.replaceChildren(...parts);
    };

    const go = async (c: Choices) => {
      if (busy) return;
      busy = true;
      const release = await keepAwake();
      progressView('Syncing…');
      const status: Status = (text, fraction = null) => {
        setProgress(text, fraction);
        const now = Date.now();
        if (now - lastTold > 300) {
          lastTold = now;
          link.tell({ kind: 'status', text, fraction });
        }
      };
      show = status;
      link.tell({ kind: 'begin' });
      let lines: string[];
      let ok = true;
      try {
        const summary = await runSync(link, plan!, c, status);
        lines = [...summary.lines, ...summary.notes];
        if (!lines.length) lines = ['Nothing needed changing.'];
      } catch (e) {
        ok = false;
        lines = [`The sync stopped: ${(e as Error).message}`];
      }
      show = () => {};
      busy = false;
      release();
      if (link.closed) return;
      link.tell({ kind: 'end', ok, lines, error: ok ? undefined : lines[0] });
      await refresh(lines);
    };

    void refresh();
  });
}
