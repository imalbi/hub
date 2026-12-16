import { initialCloudPause, isCloudPaused, nextCloudPause, type CloudPauseState } from './cloud-pause.ts';

export const CLOUD_WINDOW_MS = 60_000;

export type CloudFailureKind = 'timeout' | 'limit' | 'paused' | 'network' | 'http';

export class CloudLimiterError extends Error {
  readonly kind: CloudFailureKind;
  readonly status?: number;
  readonly detail?: string;

  constructor(kind: CloudFailureKind, options?: { status?: number; detail?: string; message?: string }) {
    super(options?.message ?? `Cloud request failed (${kind})`);
    this.name = 'CloudLimiterError';
    this.kind = kind;
    this.status = options?.status;
    this.detail = options?.detail;
  }
}

export type CloudLimiterSnapshot = {
  calls: number[];
  pause: CloudPauseState;
};

export type CloudLimiterStore = {
  read: () => CloudLimiterSnapshot | null;
  write: (snapshot: CloudLimiterSnapshot, now: number) => void;
};

export type CloudLimiterRunOptions = {
  reserve?: number;
  front?: boolean;
  signal?: AbortSignal;
};

export type CloudLimiterStatus = {
  windowCount: number;
  perMinute: number;
  pausedUntil: number | null;
};

export type CloudLimiter = {
  run: <T>(call: () => Promise<T>, options?: CloudLimiterRunOptions) => Promise<T>;
  status: () => CloudLimiterStatus;
};

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function readDetail(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'detail' in error && typeof error.detail === 'string') {
    return error.detail;
  }
  return undefined;
}

function readStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

function isTimeoutError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'timedOut' in error && error.timedOut === true) return true;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return true;
  if (error instanceof Error && 'cause' in error) return isTimeoutError(error.cause);
  return false;
}

export function classifyCloudFailure(error: unknown): { kind: CloudFailureKind; status?: number; detail?: string } {
  if (error instanceof CloudLimiterError) {
    return { kind: error.kind, status: error.status, detail: error.detail };
  }
  const detail = readDetail(error);
  const status = readStatus(error);
  if (isTimeoutError(error)) return { kind: 'timeout', detail };
  if (status === 429) return { kind: 'limit', status, detail };
  if (status !== undefined) return { kind: 'http', status, detail };
  return { kind: 'network', detail };
}

type QueueEntry = {
  front: boolean;
  grant: () => void;
  abort: () => void;
  signal?: AbortSignal;
};

/**
 * Shared rolling 60 s window and 429 pause for all cloud model calls on one server.
 * Serializes calls (`front: true` jumps ahead of background callers) and lets background callers
 * specify `reserve` so interactive turns keep headroom.
 */
export function createCloudLimiter({
  perMinute,
  store,
  now = () => Date.now(),
  windowMs = CLOUD_WINDOW_MS,
}: {
  perMinute: number | (() => number);
  store?: CloudLimiterStore;
  now?: () => number;
  windowMs?: number;
}): CloudLimiter {
  const saved = store?.read();
  let calls: number[] = saved ? saved.calls.filter((stamp) => now() - stamp < windowMs) : [];
  let pause: CloudPauseState = saved ? { ...saved.pause } : { ...initialCloudPause };
  let active = false;
  const queue: QueueEntry[] = [];

  const currentPerMinute = () => Math.max(1, typeof perMinute === 'function' ? perMinute() : perMinute);

  const prune = (t: number) => {
    const cutoff = t - windowMs;
    calls = calls.filter((stamp) => stamp > cutoff);
  };

  const persist = (t: number) => {
    prune(t);
    store?.write({ calls: [...calls], pause: { ...pause } }, t);
  };

  const acquireSlot = (front: boolean, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(abortError());
    if (!active) {
      active = true;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry: QueueEntry = {
        front,
        signal,
        grant: () => {
          signal?.removeEventListener('abort', entry.abort);
          resolve();
        },
        abort: () => {
          const index = queue.indexOf(entry);
          if (index !== -1) queue.splice(index, 1);
          reject(abortError());
        },
      };
      if (front) {
        const firstBackground = queue.findIndex((item) => !item.front);
        if (firstBackground === -1) queue.push(entry);
        else queue.splice(firstBackground, 0, entry);
      } else {
        queue.push(entry);
      }
      signal?.addEventListener('abort', entry.abort, { once: true });
    });
  };

  const releaseSlot = () => {
    const next = queue.shift();
    if (next) {
      next.grant();
    } else {
      active = false;
    }
  };

  return {
    async run<T>(call: () => Promise<T>, options?: CloudLimiterRunOptions): Promise<T> {
      const front = Boolean(options?.front);
      const signal = options?.signal;
      const reserve = Math.max(0, Math.floor(options?.reserve ?? 0));

      await acquireSlot(front, signal);
      let holding = true;
      try {
        for (;;) {
          if (signal?.aborted) throw abortError();
          const t = now();
          prune(t);
          if (isCloudPaused(pause, t)) {
            throw new CloudLimiterError('paused');
          }
          const cap = currentPerMinute();
          if (calls.length >= cap) {
            throw new CloudLimiterError('limit');
          }
          const effectiveReserve = reserve > 0 ? Math.min(reserve, Math.max(0, cap - 1)) : 0;
          const budget = cap - effectiveReserve;
          if (effectiveReserve > 0 && calls.length >= budget) {
            const oldestIndex = calls.length - budget;
            const waitMs = Math.max(1, (calls[oldestIndex] ?? t) + windowMs - t);
            holding = false;
            releaseSlot();
            await waitWithAbort(waitMs, signal);
            await acquireSlot(front, signal);
            holding = true;
            continue;
          }
          calls.push(t);
          persist(t);
          break;
        }

        try {
          const result = await call();
          if (pause.until !== 0 || pause.nextMs !== initialCloudPause.nextMs) {
            pause = nextCloudPause(pause, now(), 'ok');
            persist(now());
          }
          return result;
        } catch (error) {
          if (signal?.aborted) throw error;
          const failure = classifyCloudFailure(error);
          if (failure.kind === 'limit' && failure.status === 429) {
            const t = now();
            pause = nextCloudPause(pause, t, '429');
            persist(t);
          }
          throw new CloudLimiterError(failure.kind, { status: failure.status, detail: failure.detail });
        }
      } finally {
        if (holding) releaseSlot();
      }
    },

    status(): CloudLimiterStatus {
      const t = now();
      prune(t);
      return {
        windowCount: calls.length,
        perMinute: currentPerMinute(),
        pausedUntil: isCloudPaused(pause, t) ? pause.until : null,
      };
    },
  };
}
