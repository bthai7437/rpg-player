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

interface Modal {
  root: HTMLElement;
  panel: HTMLElement;
  close(): void;
}

function modal(kind: 'dialog' | 'sheet', onBackdrop?: () => void): Modal {
  const panel = h('div', { class: `panel ${kind}`, role: 'dialog', 'aria-modal': 'true' });
  const root = h('div', { class: `backdrop ${kind}-backdrop` }, panel);
  root.addEventListener('click', (e) => {
    if (e.target === root) onBackdrop?.();
  });
  layer().appendChild(root);
  requestAnimationFrame(() => root.classList.add('open'));
  return {
    root,
    panel,
    close() {
      root.classList.remove('open');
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
