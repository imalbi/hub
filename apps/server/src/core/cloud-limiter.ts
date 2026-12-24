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

function untilAborted(work: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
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

type ProfileBucket = {
  calls: number[];
  pause: CloudPauseState;
  /** Grows at each new pause: the outcome of a call that left before it says nothing about it. */
  pauses: number;
  restUntil: number;
  lastAnswerAt: number;
  /** The one background call that tries after a pause or a rest; the others wait for it to end. */
  probe: Promise<void> | undefined;
};

/**
 * Rolling 60 s window and 429 pause per cloud profile.
 * Only starts are counted: calls run together, however many are still in flight. Background callers specify `reserve`
 * and wait for a place, so interactive turns (`front: true`) find one at once.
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
      pauses: 0,
      restUntil: 0,
      lastAnswerAt: Number.NEGATIVE_INFINITY,
      probe: undefined,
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

  return {
    async run<T>(call: () => Promise<T>, options?: CloudLimiterRunOptions): Promise<T> {
      const profile = options?.profile || DEFAULT_CLOUD_PROFILE;
      const bucket = bucketFor(profile);
      const front = Boolean(options?.front);
      const signal = options?.signal;
      const reserve = Math.max(0, Math.floor(options?.reserve ?? 0));

      let endProbe: (() => void) | undefined;
      for (;;) {
        if (signal?.aborted) throw abortError();
        const t = now();
        prune(bucket, t);
        // The status tells a caller that the provider said "too many" from one that went silent.
        if (isCloudPaused(bucket.pause, t)) throw new CloudLimiterError('paused', { status: 429 });
        if (t < bucket.restUntil && !options?.lastResort) throw new CloudLimiterError('paused');
        const recovering = bucket.pause.until !== 0 || bucket.restUntil !== 0;
        if (recovering && bucket.probe && !front) {
          await untilAborted(bucket.probe, signal);
          continue;
        }
        const cap = resolveCap(options?.perMinute);
        if (bucket.calls.length >= cap) {
          throw new CloudLimiterError('limit');
        }
        const budget = cap - Math.min(reserve, cap - 1);
        if (reserve > 0 && bucket.calls.length >= budget) {
          const oldestIndex = bucket.calls.length - budget;
          await waitWithAbort(Math.max(1, (bucket.calls[oldestIndex] ?? t) + windowMs - t), signal);
          continue;
        }
        // No await between the count and the push: calls that arrive together can never pass the cap.
        bucket.calls.push(t);
        persist(profile, bucket, t);
        if (recovering && !bucket.probe) {
          bucket.probe = new Promise((resolve) => {
            endProbe = resolve;
          });
        }
        break;
      }

      const startedAt = now();
      const { pauses } = bucket;
      try {
        const result = await call();
        bucket.lastAnswerAt = now();
        bucket.restUntil = 0;
        const paused = bucket.pause.until !== 0 || bucket.pause.nextMs !== initialCloudPause.nextMs;
        if (paused && bucket.pauses === pauses) {
          bucket.pause = nextCloudPause(bucket.pause, now(), 'ok');
          persist(profile, bucket, now());
        }
        return result;
      } catch (error) {
        if (signal?.aborted) throw error;
        const failure = classifyCloudFailure(error);
        // Slow is not silent: somebody who got an answer meanwhile proves the provider works.
        if (failure.kind === 'timeout' && bucket.lastAnswerAt <= startedAt) bucket.restUntil = now() + CLOUD_REST_MS;
        if (failure.kind === 'limit' && failure.status === 429 && bucket.pauses === pauses) {
          const t = now();
          bucket.pause = nextCloudPause(bucket.pause, t, '429');
          bucket.pauses += 1;
          persist(profile, bucket, t);
        }
        throw new CloudLimiterError(failure.kind, { status: failure.status, detail: failure.detail });
      } finally {
        if (endProbe) {
          bucket.probe = undefined;
          endProbe();
        }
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
