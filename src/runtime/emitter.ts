/** A small version of Node's EventEmitter. */
type Listener = (...args: unknown[]) => unknown;

export class EventEmitter {
  private _events = new Map<string | symbol, Listener[]>();
  static defaultMaxListeners = 10;

  on(event: string | symbol, fn: Listener): this {
    const list = this._events.get(event) ?? [];
    list.push(fn);
    this._events.set(event, list);
    return this;
  }

  addListener(event: string | symbol, fn: Listener): this {
    return this.on(event, fn);
  }

  prependListener(event: string | symbol, fn: Listener): this {
    this._events.set(event, [fn, ...(this._events.get(event) ?? [])]);
    return this;
  }

  once(event: string | symbol, fn: Listener): this {
    const wrapped: Listener & { listener?: Listener } = (...args) => {
      this.off(event, wrapped);
      return fn.apply(this, args);
    };
    wrapped.listener = fn;
    return this.on(event, wrapped);
  }

  off(event: string | symbol, fn: Listener): this {
    const list = this._events.get(event);
    if (!list) return this;
    const i = list.findIndex((l) => l === fn || (l as { listener?: Listener }).listener === fn);
    if (i >= 0) list.splice(i, 1);
    if (list.length === 0) this._events.delete(event);
    return this;
  }

  removeListener(event: string | symbol, fn: Listener): this {
    return this.off(event, fn);
  }

  removeAllListeners(event?: string | symbol): this {
    if (event === undefined) this._events.clear();
    else this._events.delete(event);
    return this;
  }

  emit(event: string | symbol, ...args: unknown[]): boolean {
    const list = this._events.get(event);
    if (!list || list.length === 0) {
      if (event === 'error') throw args[0] instanceof Error ? args[0] : new Error(String(args[0]));
      return false;
    }
    for (const fn of [...list]) fn.apply(this, args);
    return true;
  }

  listeners(event: string | symbol): Listener[] {
    return [...(this._events.get(event) ?? [])].map((l) => (l as { listener?: Listener }).listener ?? l);
  }

  listenerCount(event: string | symbol): number {
    return this._events.get(event)?.length ?? 0;
  }

  eventNames(): Array<string | symbol> {
    return [...this._events.keys()];
  }

  setMaxListeners(): this {
    return this;
  }

  getMaxListeners(): number {
    return EventEmitter.defaultMaxListeners;
  }
}
