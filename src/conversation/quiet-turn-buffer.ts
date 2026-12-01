/** Locally authored: quiet-window batching, with strict per-conversation ordering. */
interface Waiting<T, R> {
  items: T[];
  merge: boolean;
  firstAt: number;
  readyAt: number;
  callbacks: Array<{ resolve: (value: R) => void; reject: (error: unknown) => void }>;
}

interface TurnState<T, R> {
  queue: Array<Waiting<T, R>>;
  running?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

export class QuietTurnBuffer<T, R> {
  private readonly states = new Map<string, TurnState<T, R>>();
  private closing = false;

  public constructor(
    private readonly options: {
      quietMs: number;
      maxWaitMs: number;
      handle: (items: T[]) => Promise<R>;
    },
  ) {}

  public hasPending(key: string): boolean {
    const state = this.states.get(key);
    return Boolean(state && (state.running || state.queue.length));
  }

  public enqueue(key: string, item: T, merge = true, waitMs = this.options.quietMs): Promise<R> {
    if (this.closing) return Promise.reject(new Error('Conversation buffer is closing'));
    let state = this.states.get(key);
    if (!state) {
      state = { queue: [] };
      this.states.set(key, state);
    }
    const current = state;
    const now = Date.now();
    return new Promise<R>((resolve, reject) => {
      const tail = current.queue.at(-1);
      if (merge && tail?.merge && tail.items.length < 8 && now < tail.readyAt) {
        tail.items.push(item);
        tail.callbacks.push({ resolve, reject });
        tail.readyAt = Math.min(now + waitMs, tail.firstAt + this.options.maxWaitMs);
      } else {
        if (!merge && tail) tail.readyAt = now;
        current.queue.push({
          items: [item],
          merge,
          firstAt: now,
          readyAt: merge ? now + Math.min(waitMs, this.options.maxWaitMs) : now,
          callbacks: [{ resolve, reject }],
        });
      }
      this.schedule(key, current);
    });
  }

  private schedule(key: string, state: TurnState<T, R>): void {
    clearTimeout(state.timer);
    if (state.running) return;
    const next = state.queue[0];
    if (!next) {
      this.states.delete(key);
      return;
    }
    const delay = this.closing ? 0 : Math.max(0, next.readyAt - Date.now());
    if (delay > 0) {
      state.timer = setTimeout(() => this.schedule(key, state), delay);
      return;
    }
    state.queue.shift();
    // Defer invocation until running is installed, including synchronous handler failures.
    state.running = Promise.resolve()
      .then(() => this.options.handle(next.items))
      .then(
        (value) => next.callbacks.forEach((callback) => callback.resolve(value)),
        (error) => next.callbacks.forEach((callback) => callback.reject(error)),
      )
      .finally(() => {
        state.running = undefined;
        this.schedule(key, state);
      });
  }

  public async close(): Promise<void> {
    this.closing = true;
    for (const [key, state] of this.states) this.schedule(key, state);
    while (this.states.size) {
      await Promise.all(
        [...this.states.values()]
          .map((state) => state.running)
          .filter((run): run is Promise<void> => run !== undefined),
      );
    }
  }
}

/** A brief extra pause for an unfinished opener, never a minutes-long wait. */
export function quietWindowFor(text: string, quietMs: number): number {
  return /^(?:你知道吗?|我跟你说|我跟你讲|等一下|等会|还有|然后|但是|所以|就是|对了|那个)[，,。.!！?？…\s]*$/u.test(
    text.trim(),
  )
    ? Math.max(quietMs, 3500)
    : quietMs;
}
