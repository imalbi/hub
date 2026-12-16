import { TRPCError } from '@trpc/server';
import { localDay } from './day.ts';

export type LlmUsageStore = {
  read(day: string): number;
  increment(day: string): number;
  decrement?(day: string): void;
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

export function createLlmGate(store?: LlmUsageStore, options?: { windowMs?: number }) {
  const windowMs = options?.windowMs;
  let active = false;
  let lastStart = Number.NEGATIVE_INFINITY;
  let day = '';
  let count = 0;
  const starts: number[] = [];
  const queue: (() => void)[] = [];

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

  function next() {
    active = false;
    queue.shift()?.();
  }

  function run<T>(
    cap: number,
    call: (signal: AbortSignal) => Promise<T>,
    { minIntervalMs = 0, counted = true, front = false, timeoutMs = 30_000 } = {},
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (windowMs !== undefined && counted && used() >= cap) {
        reject(new LlmGateError('cap'));
        return;
      }
      function start() {
        active = true;
        const delay = lastStart + minIntervalMs - Date.now();
        if (delay > 0) {
          setTimeout(start, delay);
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
          next();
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
          next();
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
            next();
          });
      }
      if (active && front) queue.unshift(start);
      else if (active) queue.push(start);
      else start();
    });
  }

  return Object.assign(run, {
    used,
    setStore(this: void, nextStore: LlmUsageStore) {
      store = nextStore;
    },
  });
}

export const llmGate = createLlmGate();
