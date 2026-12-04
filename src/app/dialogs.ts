/** Dialogs, bottom sheets and toasts. */
import { h, icon } from './dom';

function layer(): HTMLElement {
  let el = document.getElementById('layers');
  if (!el) {
    el = h('div', { id: 'layers' });
    document.body.appendChild(el);
  }
  return el;
}

export interface Modal {
  root: HTMLElement;
  panel: HTMLElement;
  close(): void;
}

/** Open dialogs and sheets that a tap outside closes, with what that tap does. */
const dismissible = new Map<HTMLElement, () => void>();
const openListeners = new Set<() => void>();
const openModals = new Set<HTMLElement>();

/** Calls `fn` whenever the number of open dialogs and sheets changes. Returns how to stop. */
export function onModalsChange(fn: () => void): () => void {
  openListeners.add(fn);
  return () => void openListeners.delete(fn);
}

/** True while any dialog or sheet is open. */
export function anyModalOpen(): boolean {
  return openModals.size > 0;
}

/**
 * Closes every dialog and sheet that a tap outside would close, as that tap
 * would. For leaving a screen: its menus and messages must not stay behind.
 * Progress dialogs (an import under way) stay.
 */
export function dismissModals(): void {
  for (const dismiss of [...dismissible.values()]) {
    try {
      dismiss();
    } catch (e) {
      console.error(e);
    }
  }
}

/** A dialog or sheet to fill with anything. A tap outside calls `onBackdrop`. */
export function modal(kind: 'dialog' | 'sheet', onBackdrop?: () => void): Modal {
  const panel = h('div', { class: `panel ${kind}`, role: 'dialog', 'aria-modal': 'true' });
  const root = h('div', { class: `backdrop ${kind}-backdrop` }, panel);
  root.addEventListener('click', (e) => {
    if (e.target === root) onBackdrop?.();
  });
  layer().appendChild(root);
  openModals.add(root);
  if (onBackdrop) dismissible.set(root, onBackdrop);
  const changed = () => {
    for (const fn of [...openListeners]) fn();
  };
  changed();
  requestAnimationFrame(() => root.classList.add('open'));
  return {
    root,
    panel,
    close() {
      dismissible.delete(root);
      openModals.delete(root);
      root.classList.remove('open');
      changed();
      setTimeout(() => root.remove(), 200);
    },
  };
}

export interface SheetAction {
  label: string;
  icon?: string;
  danger?: boolean;
  onClick: () => void;
}

/** A list of actions sliding up from the bottom (like the iOS share menu). */
export function actionSheet(title: string, actions: SheetAction[]): void {
  const m = modal('sheet', () => m.close());
  m.panel.append(
    h('div', { class: 'sheet-title' }, title),
    ...actions.map((a) =>
      h(
        'button',
        {
          class: `sheet-item${a.danger ? ' danger' : ''}`,
          onClick: () => {
            m.close();
            a.onClick();
          },
        },
        a.icon ? icon(a.icon) : null,
        h('span', null, a.label),
      ),
    ),
    h('button', { class: 'sheet-item cancel', onClick: () => m.close() }, 'Cancel'),
  );
}

export function confirmDialog(title: string, message: string, okLabel = 'OK', danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    const m = modal('dialog', () => done(false));
    const done = (v: boolean) => {
      m.close();
      resolve(v);
    };
    m.panel.append(
      h('h2', null, title),
      h('p', null, message),
      h(
        'div',
        { class: 'dialog-buttons' },
        h('button', { class: 'btn secondary', onClick: () => done(false) }, 'Cancel'),
        h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, onClick: () => done(true) }, okLabel),
      ),
    );
  });
}

export function alertDialog(title: string, message: string | Node, okLabel = 'OK'): Promise<void> {
  return new Promise((resolve) => {
    const m = modal('dialog', () => done());
    const done = () => {
      m.close();
      resolve();
    };
    m.panel.append(
      h('h2', null, title),
      typeof message === 'string' ? h('p', null, message) : message,
      h('div', { class: 'dialog-buttons' }, h('button', { class: 'btn primary', onClick: done }, okLabel)),
    );
  });
}

export interface ProgressDialog {
  update(text: string, fraction: number | null, detail?: string): void;
  close(): void;
}

export function progressDialog(title: string, onCancel?: () => void): ProgressDialog {
  const m = modal('dialog');
  const text = h('p', { class: 'progress-text' }, 'Starting…');
  const fill = h('div', { class: 'progress-fill' });
  const bar = h('div', { class: 'progress-bar' }, fill);
  const detail = h('p', { class: 'progress-detail' });
  m.panel.append(h('h2', null, title), text, bar, detail);
  if (onCancel) {
    m.panel.append(
      h('div', { class: 'dialog-buttons' }, h('button', { class: 'btn secondary', onClick: () => onCancel() }, 'Cancel')),
    );
  }
  return {
    update(t, fraction, d) {
      text.textContent = t;
      bar.classList.toggle('indeterminate', fraction === null);
      if (fraction !== null) fill.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
      detail.textContent = d ?? '';
    },
    close: () => m.close(),
  };
}

export function toast(message: string, opts: { action?: { label: string; onClick: () => void }; timeout?: number; error?: boolean } = {}): () => void {
  const el = h('div', { class: `toast${opts.error ? ' error' : ''}`, role: 'status' }, h('span', null, message));
  const close = () => {
    el.classList.remove('open');
    setTimeout(() => el.remove(), 200);
  };
  if (opts.action) {
    const a = opts.action;
    el.append(
      h('button', {
        class: 'toast-action',
        onClick: () => {
          close();
          a.onClick();
        },
      }, a.label),
    );
  }
  el.append(h('button', { class: 'toast-close', 'aria-label': 'Dismiss', onClick: close }, icon('close', 16)));
  let stack = document.getElementById('toasts');
  if (!stack) {
    stack = h('div', { id: 'toasts' });
    document.body.appendChild(stack);
  }
  stack.appendChild(el);
  requestAnimationFrame(() => el.classList.add('open'));
  if (opts.timeout !== 0) setTimeout(close, opts.timeout ?? (opts.action ? 10000 : 5000));
  return close;
}
