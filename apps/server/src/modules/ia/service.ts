import {
  LlmUnavailableError,
  type LlmCapability,
  type LlmChatInput,
  type LlmChatResult,
  type LlmChatStreamInput,
  type LlmLanes,
  type LlmOptions,
} from '../../core/capabilities.ts';
import {
  classifyCloudFailure,
  CloudLimiterError,
  createCloudLimiter,
  type CloudLimiter,
  type CloudLimiterStatus,
} from '../../core/cloud-limiter.ts';
import type { CoreConfig, NodeRole } from '../../core/config-schema.ts';
import type { LlmGate } from '../../core/llm-gate.ts';
import { cloudChat, cloudChatStream, LlmHttpError, localChat, localChatStream } from '../../core/llm-http.ts';
import type { Db } from '../../db/index.ts';
import { createCloudLimiterStore } from '../../db/llm-usage.ts';

const DEFAULT_LOCAL_TIMEOUT_MS = 120_000;
const DEFAULT_CLOUD_TIMEOUT_MS = 30_000;

export type IaStatus = {
  lanes: LlmLanes;
  cloud: CloudLimiterStatus;
};

export type IaService = {
  capability: LlmCapability;
  status: () => IaStatus;
};

function localFailureReason(error: unknown): string {
  if (error instanceof LlmHttpError) {
    return error.status !== undefined ? `http_${error.status}` : 'network';
  }
  if (error instanceof Error && error.message === 'Peer node offline') return 'peer_offline';
  if (error instanceof Error && error.name === 'LlmGateError') return error.message;
  return 'error';
}

function withTimeout<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return run(controller.signal).then(
    (result) => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      return result;
    },
    (error: unknown) => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (timedOut && !externalSignal?.aborted) {
        throw new CloudLimiterError('timeout');
      }
      throw error;
    },
  );
}

export function createIaService({
  config,
  role = 'standalone',
  fetch,
  gate,
  db,
  log,
  now,
  limiter,
}: {
  config: CoreConfig['assistant'] | (() => CoreConfig['assistant']);
  role?: NodeRole;
  fetch: typeof globalThis.fetch;
  gate: LlmGate;
  db?: Db;
  log: { warn: (obj: Record<string, unknown>, msg: string) => void };
  now?: () => number;
  limiter?: CloudLimiter;
}): IaService {
  const getConfig = typeof config === 'function' ? config : () => config;
  const initialConfig = getConfig();
  if (role === 'secondary' && (initialConfig.cloud.url || initialConfig.cloud.apiKey)) {
    log.warn(
      { event: 'ia.cloud.secondary_ignored' },
      'Cloud model is ignored on secondary nodes; only the primary uses the cloud lane',
    );
  } else if (role !== 'secondary' && initialConfig.cloud.url && !initialConfig.cloud.apiKey) {
    log.warn(
      { event: 'assistant.cloud.no_key' },
      'Assistant cloud URL is configured without an API key; cloud model disabled',
    );
  }

  const cloudLimiter =
    limiter ??
    createCloudLimiter({
      perMinute: () => getConfig().cloud.perMinute,
      store: db ? createCloudLimiterStore(db) : undefined,
      now,
    });

  const lanes = (): LlmLanes => {
    const current = getConfig();
    return {
      local: Boolean(current.model.trim()),
      cloud: role !== 'secondary' && Boolean(current.cloud.url && current.cloud.apiKey && current.cloud.model),
    };
  };

  function runLocal<T>(options: LlmOptions, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!lanes().local) return Promise.reject(new LlmUnavailableError('local'));
    const timeoutMs = options.localTimeoutMs ?? options.timeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS;
    return gate(
      0,
      (gateSignal) => {
        const signal = options.signal ? AbortSignal.any([gateSignal, options.signal]) : gateSignal;
        return call(signal);
      },
      { counted: false, front: Boolean(options.front), timeoutMs },
    );
  }

  function runCloud<T>(
    options: LlmOptions,
    call: (signal: AbortSignal, target: { url: string; apiKey: string }) => Promise<T>,
  ): Promise<T> {
    if (!lanes().cloud) return Promise.reject(new LlmUnavailableError('cloud'));
    const timeoutMs = options.cloudTimeoutMs ?? options.timeoutMs ?? DEFAULT_CLOUD_TIMEOUT_MS;
    const current = getConfig();
    const target = { url: current.cloud.url, apiKey: current.cloud.apiKey ?? '' };
    return cloudLimiter.run(() => withTimeout(timeoutMs, options.signal, (signal) => call(signal, target)), {
      reserve: options.reserve,
      front: Boolean(options.front),
      signal: options.signal,
    });
  }

  async function dispatch(
    options: LlmOptions,
    runOnLocal: () => Promise<LlmChatResult>,
    runOnCloud: () => Promise<LlmChatResult>,
    hasEmitted: () => boolean,
  ): Promise<LlmChatResult> {
    const available = lanes();
    if (options.lane === 'local') return runOnLocal();
    if (options.lane === 'cloud') return runOnCloud();

    if (options.lane === 'cloud-first') {
      if (!available.cloud && !available.local) throw new LlmUnavailableError('cloud-first'); // guard-private: allow lane flag, not a hostname
      if (!available.cloud) return runOnLocal();
      try {
        return await runOnCloud();
      } catch (error) {
        if (options.signal?.aborted || hasEmitted() || !available.local) throw error; // guard-private: allow lane flag, not a hostname
        const failure = classifyCloudFailure(error);
        log.warn(
          {
            event: 'ia.fallback',
            feature: options.feature,
            from: 'cloud',
            to: 'local',
            kind: failure.kind,
            ...(failure.status !== undefined ? { status: failure.status } : {}),
            ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
          },
          'Cloud lane unavailable; falling back to local lane',
        );
        return runOnLocal();
      }
    }

    if (!available.local && !available.cloud) throw new LlmUnavailableError('local-first'); // guard-private: allow lane flag, not a hostname
    if (!available.local) return runOnCloud(); // guard-private: allow lane flag, not a hostname
    try {
      return await runOnLocal();
    } catch (error) {
      if (options.signal?.aborted || hasEmitted() || !available.cloud) throw error;
      log.warn(
        {
          event: 'ia.fallback',
          feature: options.feature,
          from: 'local',
          to: 'cloud',
          reason: localFailureReason(error),
        },
        'Local lane unavailable; falling back to cloud lane',
      );
      return runOnCloud();
    }
  }

  const capability: LlmCapability = {
    lanes,
    chat(input: LlmChatInput, options: LlmOptions): Promise<LlmChatResult> {
      const current = getConfig();
      const numCtx = input.numCtx ?? current.numCtx;
      return dispatch(
        options,
        async () => {
          const result = await runLocal(options, (signal) =>
            localChat(fetch, {
              ...input,
              model: current.model,
              numCtx,
              reasoningEffort: options.reasoningEffort,
              signal,
            }),
          );
          return { ...result, lane: 'local', model: current.model };
        },
        async () => {
          const result = await runCloud(options, (signal, target) =>
            cloudChat(
              fetch,
              {
                ...input,
                model: current.cloud.model,
                numCtx,
                reasoningEffort: options.reasoningEffort,
                signal,
              },
              target,
            ),
          );
          return { ...result, lane: 'cloud', model: current.cloud.model };
        },
        () => false,
      );
    },
    chatStream(input: LlmChatStreamInput, options: LlmOptions): Promise<LlmChatResult> {
      const current = getConfig();
      const numCtx = input.numCtx ?? current.numCtx;
      let emitted = false;
      const wrappedInput: LlmChatStreamInput = input.onChunk
        ? {
            ...input,
            onChunk: (chunk: string) => {
              emitted = true;
              input.onChunk?.(chunk);
            },
          }
        : input;
      return dispatch(
        options,
        async () => {
          const result = await runLocal(options, (signal) =>
            localChatStream(fetch, {
              ...wrappedInput,
              model: current.model,
              numCtx,
              reasoningEffort: options.reasoningEffort,
              signal,
            }),
          );
          return { ...result, lane: 'local', model: current.model };
        },
        async () => {
          const result = await runCloud(options, (signal, target) =>
            cloudChatStream(
              fetch,
              {
                ...wrappedInput,
                model: current.cloud.model,
                numCtx,
                reasoningEffort: options.reasoningEffort,
                signal,
              },
              target,
            ),
          );
          return { ...result, lane: 'cloud', model: current.cloud.model };
        },
        () => emitted,
      );
    },
  };

  return {
    capability,
    status: () => ({
      lanes: lanes(),
      cloud: cloudLimiter.status(),
    }),
  };
}
