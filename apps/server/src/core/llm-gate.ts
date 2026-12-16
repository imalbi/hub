import { TRPCError } from '@trpc/server';
import { localDay } from './day.ts';

export type LlmUsageStore = {
  read(day: string): number;
  increment(day: string): number;
  decrement?(day: string): void;
};

export type Concurrency = number | (() => number);

export type LlmGateRunOptions = {
  minIntervalMs?: number;
  counted?: boolean;
  front?: boolean;
  timeoutMs?: number;
};

export type LlmGate = {
  <T>(cap: number, call: (signal: AbortSignal) => Promise<T>, options?: LlmGateRunOptions): Promise<T>;
  used: () => number;
  setStore: (nextStore: LlmUsageStore) => void;
  setConcurrency?: (nextConcurrency: Concurrency) => void;
};

/** A call that never reached a model: the peer holding the local LLM is offline. */
function isPeerOffline(error: unknown): boolean {
  return error instanceof TRPCError && error.code === 'PRECONDITION_FAILED' && error.message === 'Peer node offline';
}

export class LlmGateError extends Error {
  readonly reason: 'cap' | 'timeout';
  constructor(reason: 'cap' | 'timeout') {
    super(reason);
    this.reason = reason;
  }
}

export function createLlmGate(
  store?: LlmUsageStore,
  options?: { windowMs?: number; concurrency?: Concurrency },
): LlmGate {
  const windowMs = options?.windowMs;
  let concurrency: Concurrency = options?.concurrency ?? 1;
  let running = 0;
  let lastStart = Number.NEGATIVE_INFINITY;
  let day = '';
  let count = 0;
  const starts: number[] = [];
  const queue: (() => void)[] = [];

  function maxConcurrency() {
    const raw = typeof concurrency === 'function' ? concurrency() : concurrency;
    return Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 1;
  }

  function prune(now: number) {
    if (windowMs === undefined) return;
    while (starts.length > 0) {
      const oldest = starts[0];
      if (oldest === undefined || now - oldest < windowMs) break;
      starts.shift();
    }
  }

  function used() {
    if (windowMs !== undefined) {
      prune(Date.now());
      return starts.length;
    }
    const today = localDay(new Date());
    if (store) return store.read(today);
    if (day !== today) {
      day = today;
      count = 0;
    }
    return count;
  }

  function launch(task: () => void) {
    running++;
    task();
  }

  function drain() {
    while (running < maxConcurrency() && queue.length > 0) {
      const task = queue.shift();
      if (task) launch(task);
    }
  }

  function release() {
    running = Math.max(0, running - 1);
    drain();
  }

  function run<T>(
    cap: number,
    call: (signal: AbortSignal) => Promise<T>,
    { minIntervalMs = 0, counted = true, front = false, timeoutMs = 30_000 }: LlmGateRunOptions = {},
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (windowMs !== undefined && counted && used() >= cap) {
        reject(new LlmGateError('cap'));
        return;
      }
      function attempt() {
        const delay = lastStart + minIntervalMs - Date.now();
        if (delay > 0) {
          setTimeout(attempt, delay);
          return;
        }
        let countedDay: string | undefined;
        try {
          if (counted) {
            if (windowMs !== undefined) {
              const now = Date.now();
              prune(now);
              if (starts.length >= cap) throw new LlmGateError('cap');
              starts.push(now);
            } else {
              if (used() >= cap) throw new LlmGateError('cap');
              countedDay = localDay(new Date());
              if (store) store.increment(countedDay);
              else count++;
            }
          }
        } catch (error) {
          reject(error);
          release();
          return;
        }
        lastStart = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => {
          controller.abort();
          reject(new LlmGateError('timeout'));
        }, timeoutMs);
        let work: Promise<T>;
        try {
          work = call(controller.signal);
        } catch (error) {
          clearTimeout(timer);
          reject(error);
          release();
          return;
        }
        const refund = (error: unknown) => {
          if (countedDay === undefined || !isPeerOffline(error)) return;
          if (store) store.decrement?.(countedDay);
          else if (day === countedDay) count = Math.max(0, count - 1);
        };
        void work
          .then(resolve, (error: unknown) => {
            refund(error);
            reject(error);
          })
          .finally(() => {
            clearTimeout(timer);
            release();
          });
      }
      if (front) queue.unshift(attempt);
      else queue.push(attempt);
      drain();
    });
  }

  return Object.assign(run, {
    used: () => used(),
    setStore: (nextStore: LlmUsageStore) => {
      store = nextStore;
    },
    setConcurrency: (nextConcurrency: Concurrency) => {
      concurrency = nextConcurrency;
      drain();
    },
  });
}

export const llmGate: LlmGate = createLlmGate();
