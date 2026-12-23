import { initialCloudPause, isCloudPaused, nextCloudPause, type CloudPauseState } from './cloud-pause.ts';

export const CLOUD_WINDOW_MS = 60_000;
/** After a timeout nobody else waits for a silent provider for this long. */
export const CLOUD_REST_MS = 3 * 60_000;
export const DEFAULT_CLOUD_PROFILE = 'default';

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
  read: (profile?: string) => CloudLimiterSnapshot | null;
  write: (snapshot: CloudLimiterSnapshot, now: number, profile?: string) => void;
};

export type CloudLimiterRunOptions = {
  profile?: string;
  perMinute?: number;
  reserve?: number;
  front?: boolean;
  /** No other model can answer: try even during the rest that follows a timeout (a 429 pause still holds). */
  lastResort?: boolean;
  signal?: AbortSignal;
};

export type CloudLimiterStatus = {
  windowCount: number;
  perMinute: number;
  pausedUntil: number | null;
};

export type CloudLimiter = {
  run: <T>(call: () => Promise<T>, options?: CloudLimiterRunOptions) => Promise<T>;
  status: (profile?: string, perMinute?: number) => CloudLimiterStatus;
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

type ProfileBucket = {
  calls: number[];
  pause: CloudPauseState;
  restUntil: number;
  active: boolean;
  queue: QueueEntry[];
};

/**
 * Rolling 60 s window and 429 pause per cloud profile.
 * Serializes calls per profile (`front: true` jumps ahead of background callers) and lets background callers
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
  const buckets = new Map<string, ProfileBucket>();

  const defaultPerMinute = () => Math.max(1, typeof perMinute === 'function' ? perMinute() : perMinute);
  const resolveCap = (override?: number) => Math.max(1, override ?? defaultPerMinute());

  const bucketFor = (profile: string): ProfileBucket => {
    const existing = buckets.get(profile);
    if (existing) return existing;
    const saved = store?.read(profile);
    const created: ProfileBucket = {
      calls: saved ? saved.calls.filter((stamp) => now() - stamp < windowMs) : [],
      pause: saved ? { ...saved.pause } : { ...initialCloudPause },
      restUntil: 0,
      active: false,
      queue: [],
    };
    buckets.set(profile, created);
    return created;
  };

  const prune = (bucket: ProfileBucket, t: number) => {
    const cutoff = t - windowMs;
    bucket.calls = bucket.calls.filter((stamp) => stamp > cutoff);
  };

  const persist = (profile: string, bucket: ProfileBucket, t: number) => {
    prune(bucket, t);
    store?.write({ calls: [...bucket.calls], pause: { ...bucket.pause } }, t, profile);
  };

  const acquireSlot = (bucket: ProfileBucket, front: boolean, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(abortError());
    if (!bucket.active) {
      bucket.active = true;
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
          const index = bucket.queue.indexOf(entry);
          if (index !== -1) bucket.queue.splice(index, 1);
          reject(abortError());
        },
      };
      if (front) {
        const firstBackground = bucket.queue.findIndex((item) => !item.front);
        if (firstBackground === -1) bucket.queue.push(entry);
        else bucket.queue.splice(firstBackground, 0, entry);
      } else {
        bucket.queue.push(entry);
      }
      signal?.addEventListener('abort', entry.abort, { once: true });
    });
  };

  const releaseSlot = (bucket: ProfileBucket) => {
    const next = bucket.queue.shift();
    if (next) {
      next.grant();
    } else {
      bucket.active = false;
    }
  };

  return {
    async run<T>(call: () => Promise<T>, options?: CloudLimiterRunOptions): Promise<T> {
      const profile = options?.profile || DEFAULT_CLOUD_PROFILE;
      const bucket = bucketFor(profile);
      const front = Boolean(options?.front);
      const signal = options?.signal;
      const reserve = Math.max(0, Math.floor(options?.reserve ?? 0));

      await acquireSlot(bucket, front, signal);
      let holding = true;
      try {
        for (;;) {
          if (signal?.aborted) throw abortError();
          const t = now();
          prune(bucket, t);
          if (isCloudPaused(bucket.pause, t) || (t < bucket.restUntil && !options?.lastResort)) {
            throw new CloudLimiterError('paused');
          }
          const cap = resolveCap(options?.perMinute);
          if (bucket.calls.length >= cap) {
            throw new CloudLimiterError('limit');
          }
          const effectiveReserve = reserve > 0 ? Math.min(reserve, Math.max(0, cap - 1)) : 0;
          const budget = cap - effectiveReserve;
          if (effectiveReserve > 0 && bucket.calls.length >= budget) {
            const oldestIndex = bucket.calls.length - budget;
            const waitMs = Math.max(1, (bucket.calls[oldestIndex] ?? t) + windowMs - t);
            holding = false;
            releaseSlot(bucket);
            await waitWithAbort(waitMs, signal);
            await acquireSlot(bucket, front, signal);
            holding = true;
            continue;
          }
          bucket.calls.push(t);
          persist(profile, bucket, t);
          break;
        }

        try {
          const result = await call();
          bucket.restUntil = 0;
          if (bucket.pause.until !== 0 || bucket.pause.nextMs !== initialCloudPause.nextMs) {
            bucket.pause = nextCloudPause(bucket.pause, now(), 'ok');
            persist(profile, bucket, now());
          }
          return result;
        } catch (error) {
          if (signal?.aborted) throw error;
          const failure = classifyCloudFailure(error);
          if (failure.kind === 'timeout') bucket.restUntil = now() + CLOUD_REST_MS;
          if (failure.kind === 'limit' && failure.status === 429) {
            const t = now();
            bucket.pause = nextCloudPause(bucket.pause, t, '429');
            persist(profile, bucket, t);
          }
          throw new CloudLimiterError(failure.kind, { status: failure.status, detail: failure.detail });
        }
      } finally {
        if (holding) releaseSlot(bucket);
      }
    },

    status(profile = DEFAULT_CLOUD_PROFILE, perMinuteOverride?: number): CloudLimiterStatus {
      const bucket = bucketFor(profile || DEFAULT_CLOUD_PROFILE);
      const t = now();
      prune(bucket, t);
      return {
        windowCount: bucket.calls.length,
        perMinute: resolveCap(perMinuteOverride),
        pausedUntil: isCloudPaused(bucket.pause, t) ? bucket.pause.until : null,
      };
    },
  };
}
