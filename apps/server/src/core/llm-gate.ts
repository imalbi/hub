import PQueue from 'p-queue';

export type LlmGateRunOptions = {
  front?: boolean;
  timeoutMs?: number;
};

export type LlmGate = {
  <T>(call: (signal: AbortSignal) => Promise<T>, options?: LlmGateRunOptions): Promise<T>;
  setConcurrency: (concurrency: number) => void;
};

export class LlmGateError extends Error {
  readonly reason: 'cap' | 'timeout';
  constructor(reason: 'cap' | 'timeout') {
    super(reason);
    this.reason = reason;
  }
}

/** The queue in front of the local model: `concurrency` calls at a time, `front` calls before the waiting ones. */
export function createLlmGate(concurrency = 1): LlmGate {
  const queue = new PQueue({ concurrency });

  function run<T>(
    call: (signal: AbortSignal) => Promise<T>,
    { front = false, timeoutMs = 30_000 }: LlmGateRunOptions = {},
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // Not p-queue's own `timeout`: it frees the lane at once, and the next call would overlap one the model still runs.
      void queue.add(
        async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => {
            controller.abort();
            reject(new LlmGateError('timeout'));
          }, timeoutMs);
          try {
            resolve(await call(controller.signal));
          } catch (error) {
            reject(error);
          } finally {
            clearTimeout(timer);
          }
        },
        { priority: front ? 1 : 0 },
      );
    });
  }

  return Object.assign(run, {
    setConcurrency: (next: number) => {
      queue.concurrency = next;
    },
  });
}

export const llmGate: LlmGate = createLlmGate();
