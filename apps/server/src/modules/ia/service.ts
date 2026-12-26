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
import type { CloudProfile, CloudReasoning, CoreConfig, NodeRole } from '../../core/config-schema.ts';
import { isPeerOffline } from '../../core/errors.ts';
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

export function activeCloud(
  config: CoreConfig['assistant'] | { cloud: CoreConfig['assistant']['cloud'] },
): CloudProfile | undefined {
  const { active, profiles } = config.cloud;
  if (!active) return undefined;
  return profiles.find((profile) => profile.id === active);
}

export type IaService = {
  capability: LlmCapability;
  status: () => IaStatus;
};

function localFailureReason(error: unknown): string {
  if (error instanceof LlmHttpError) {
    return error.status !== undefined ? `http_${error.status}` : 'network';
  }
  if (isPeerOffline(error)) return 'peer_offline';
  if (error instanceof Error && error.name === 'LlmGateError') return error.message;
  return 'error';
}

export function withTimeout<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  run: (signal: AbortSignal, onData: () => void) => Promise<T>,
  silenceMs?: number,
): Promise<T> {
  if (externalSignal?.aborted) {
    return Promise.reject(externalSignal.reason);
  }
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const giveUp = () => {
    timedOut = true;
    controller.abort();
  };
  const timer = setTimeout(giveUp, timeoutMs);
  let silence: ReturnType<typeof setTimeout> | undefined;
  const onData = () => {
    clearTimeout(silence);
    if (silenceMs !== undefined && !controller.signal.aborted) silence = setTimeout(giveUp, silenceMs);
  };
  onData();
  const cleanUp = () => {
    clearTimeout(timer);
    clearTimeout(silence);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  };
  // A synchronous throw in run must still clear the timer and the listener.
  return new Promise<T>((resolve) => resolve(run(controller.signal, onData))).then(
    (result) => {
      cleanUp();
      return result;
    },
    (error: unknown) => {
      cleanUp();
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
  const initialProfile = activeCloud(initialConfig);
  const hasConfiguredCloud = initialConfig.cloud.profiles.some((profile) =>
    Boolean(profile.url && (profile.apiKey || profile.model)),
  );
  if (role === 'secondary' && (initialProfile?.url || initialProfile?.apiKey || hasConfiguredCloud)) {
    log.warn(
      { event: 'ia.cloud.secondary_ignored' },
      'Cloud model is ignored on secondary nodes; only the primary uses the cloud lane',
    );
  } else if (role !== 'secondary' && initialProfile?.url && !initialProfile.apiKey) {
    log.warn(
      { event: 'ia.cloud.no_key' },
      'Assistant cloud URL is configured without an API key; cloud model disabled',
    );
  }

  const cloudLimiter =
    limiter ??
    createCloudLimiter({
      perMinute: () => activeCloud(getConfig())?.perMinute ?? 30,
      store: db ? createCloudLimiterStore(db) : undefined,
      now,
    });

  type RequestSnapshot = {
    assistant: CoreConfig['assistant'];
    cloud: CloudProfile | undefined;
    lanes: LlmLanes;
  };

  const takeSnapshot = (): RequestSnapshot => {
    const assistant = getConfig();
    const cloud = activeCloud(assistant);
    return {
      assistant,
      cloud,
      lanes: {
        local: Boolean(assistant.model.trim()),
        cloud: role !== 'secondary' && Boolean(cloud && cloud.url && cloud.apiKey && cloud.model),
      },
    };
  };

  const lanes = (): LlmLanes => takeSnapshot().lanes;

  function runLocal<T>(
    snapshot: RequestSnapshot,
    options: LlmOptions,
    call: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const { local } = snapshot.lanes;
    if (!local) return Promise.reject(new LlmUnavailableError('local'));
    const timeoutMs = options.localTimeoutMs ?? options.timeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS;
    return gate(
      (gateSignal) => {
        const signal = options.signal ? AbortSignal.any([gateSignal, options.signal]) : gateSignal;
        return call(signal);
      },
      { front: Boolean(options.front), timeoutMs },
    );
  }

  function runCloud<T>(
    snapshot: RequestSnapshot,
    options: LlmOptions,
    call: (
      signal: AbortSignal,
      target: { url: string; apiKey: string; reasoning: CloudReasoning },
      model: string,
      onData: (() => void) | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    const profile = snapshot.cloud;
    if (!snapshot.lanes.cloud || !profile) return Promise.reject(new LlmUnavailableError('cloud'));
    const timeoutMs = options.cloudTimeoutMs ?? options.timeoutMs ?? DEFAULT_CLOUD_TIMEOUT_MS;
    const target = { url: profile.url, apiKey: profile.apiKey ?? '', reasoning: profile.reasoning };
    return cloudLimiter.run(
      () =>
        withTimeout(
          timeoutMs,
          options.signal,
          (signal, onData) =>
            call(signal, target, profile.model, options.cloudSilenceMs === undefined ? undefined : onData),
          options.cloudSilenceMs,
        ),
      {
        profile: profile.id,
        perMinute: profile.perMinute,
        reserve: options.reserve,
        front: Boolean(options.front),
        lastResort: options.lastResort,
        signal: options.signal,
      },
    );
  }

  // One payload-free warning per final failure, so no caller has to classify provider errors.
  async function dispatch(
    snapshot: RequestSnapshot,
    options: LlmOptions,
    runOnLocal: () => Promise<LlmChatResult>,
    runOnCloud: () => Promise<LlmChatResult>,
    hasEmitted: () => boolean,
  ): Promise<LlmChatResult> {
    try {
      return await route(snapshot, options, runOnLocal, runOnCloud, hasEmitted);
    } catch (error) {
      if (!options.signal?.aborted && !options.callerLogs && !(error instanceof LlmUnavailableError)) {
        const { kind, status } = classifyCloudFailure(error);
        log.warn(
          {
            event: 'ia.failed',
            feature: options.feature,
            lane: options.lane,
            errorName: error instanceof Error ? error.name : typeof error,
            kind,
            ...(status !== undefined ? { status } : {}),
          },
          'LLM call failed',
        );
      }
      throw error;
    }
  }

  async function route(
    snapshot: RequestSnapshot,
    options: LlmOptions,
    runOnLocal: () => Promise<LlmChatResult>,
    runOnCloud: () => Promise<LlmChatResult>,
    hasEmitted: () => boolean,
  ): Promise<LlmChatResult> {
    const available = snapshot.lanes;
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
      const snapshot = takeSnapshot();
      const numCtx = input.numCtx ?? snapshot.assistant.numCtx;
      return dispatch(
        snapshot,
        options,
        async () => {
          const result = await runLocal(snapshot, options, (signal) =>
            localChat(fetch, {
              ...input,
              model: snapshot.assistant.model,
              numCtx,
              reasoningEffort: options.reasoningEffort,
              signal,
            }),
          );
          return { ...result, lane: 'local', model: snapshot.assistant.model };
        },
        async () => {
          const cloudModel = snapshot.cloud?.model ?? '';
          const result = await runCloud(snapshot, options, (signal, target, model, onData) =>
            cloudChat(
              fetch,
              {
                ...input,
                model,
                numCtx,
                onData,
                signal,
              },
              target,
            ),
          );
          return { ...result, lane: 'cloud', model: cloudModel };
        },
        () => false,
      );
    },
    chatStream(input: LlmChatStreamInput, options: LlmOptions): Promise<LlmChatResult> {
      const snapshot = takeSnapshot();
      const numCtx = input.numCtx ?? snapshot.assistant.numCtx;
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
        snapshot,
        options,
        async () => {
          const result = await runLocal(snapshot, options, (signal) =>
            localChatStream(fetch, {
              ...wrappedInput,
              model: snapshot.assistant.model,
              numCtx,
              reasoningEffort: options.reasoningEffort,
              signal,
            }),
          );
          return { ...result, lane: 'local', model: snapshot.assistant.model };
        },
        async () => {
          const cloudModel = snapshot.cloud?.model ?? '';
          const result = await runCloud(snapshot, options, (signal, target, model, onData) =>
            cloudChatStream(
              fetch,
              {
                ...wrappedInput,
                model,
                numCtx,
                onData,
                signal,
              },
              target,
            ),
          );
          return { ...result, lane: 'cloud', model: cloudModel };
        },
        () => emitted,
      );
    },
  };

  return {
    capability,
    status: () => {
      const snapshot = takeSnapshot();
      return {
        lanes: snapshot.lanes,
        cloud: cloudLimiter.status(snapshot.cloud?.id, snapshot.cloud?.perMinute ?? 30),
      };
    },
  };
}
