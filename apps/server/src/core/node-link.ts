import { randomUUID } from 'node:crypto';
import { WebSocket as NodeWebSocket } from 'node:http';
import { callTRPCProcedure, getTRPCErrorFromUnknown, TRPCError, type AnyRouter } from '@trpc/server';
import type { AssistantAnswer } from './assistant.ts';
import type { Client } from './auth.ts';
import { createLlmGate, type LlmGate } from './llm-gate.ts';
import { peerOffline, receivedError } from './errors.ts';
import { isStreamingLlmBody, validateLlmFetchRequest } from './llm-remote.ts';
import type { NodeHubLog } from './node-hub.ts';
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  NODE_PROTOCOL,
  fitsBarJsonBytes,
  parsePrimaryFrame,
  type DesktopNotification,
  type DesktopPill,
  type ForwardedCaller,
  type HelloFrame,
  type PeerModuleInfo,
  type PrimaryFrame,
  type SearchBarRow,
} from './node-protocol.ts';
import { readNodeTokenFile } from './node-token-file.ts';
import { checkRemotePolicy, type RemotePolicy } from './remote-policy.ts';
import type { Context } from './trpc.ts';
import { themeValuesSchema } from './theme-values.ts';

const HEARTBEAT_DEAD_MS = HEARTBEAT_INTERVAL_MS + HEARTBEAT_TIMEOUT_MS;
const ASSISTANT_ASK_TIMEOUT_MS = 45_000;
const SEARCH_ASK_TIMEOUT_MS = 4_000;
const BAR_CALL_TIMEOUT_MS = 4_000;
const DEFAULT_RECONNECT_MS = 5_000;
// At boot the hub can start before the local LLM engine answers; keep probing so the link can announce local-llm later.
const DEFAULT_PROBE_RETRY_MS = 15_000;
const CALLER_TTL_MS = 60_000;
const MAX_LLM_CHUNK_CHARS = 256 * 1024;
const WS_OPEN = 1;
const DESKTOP_CAPABILITY_MODULES = new Set(['audio', 'media', 'system']);

function mapForwardedCaller(caller: ForwardedCaller, now = Date.now()): Client {
  if (caller.kind === 'owner')
    return { kind: 'device', deviceId: 0, expiresAt: now + CALLER_TTL_MS, scope: 'owner-desk' };
  if (caller.kind === 'device') return { kind: 'device', deviceId: 0, expiresAt: now + CALLER_TTL_MS, scope: 'deck' };
  // Only reached after `checkRemotePolicy` limited a `pc` caller to `voice.` and `catalog.` paths.
  if (caller.kind === 'pc') return { kind: 'loopback' };
  return { kind: 'agent', agentId: 0, name: caller.name };
}

export type NodeClientSocket = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code: number; reason: string }) => void): void;
  addEventListener(type: 'error', listener: () => void): void;
};

export type NodeSocketFactory = (url: string, init: { headers: Record<string, string> }) => NodeClientSocket;

const silentLog: NodeHubLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** Derives the advertised `desktop` capability from the node's active public desktop modules. */
export function capabilitiesForModules(modules: readonly PeerModuleInfo[]): string[] {
  return modules.some((mod) => mod.status === 'on' && DESKTOP_CAPABILITY_MODULES.has(mod.name)) ? ['desktop'] : [];
}

function buildNodeWsUrl(primaryUrl: string): string {
  const url = new URL('/node/ws', primaryUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function messageByteLength(data: unknown): number | null {
  if (typeof data === 'string') return Buffer.byteLength(data, 'utf8');
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  return null;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === 'function'
  );
}

export async function consumeAsyncIterable(
  iterator: AsyncIterator<unknown>,
  signal: AbortSignal,
  shouldStop: () => boolean,
  onValue: (value: unknown) => void,
  onError: (error: unknown) => void,
  onDone: () => void,
) {
  while (true) {
    // One abort promise per step: racing against a single long-lived one keeps every value until the subscription ends.
    let onAbort = () => {};
    const aborted = new Promise<{ kind: 'abort' }>((resolve) => {
      onAbort = () => resolve({ kind: 'abort' });
    });
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    const nextPromise = iterator.next().then(
      (step) => ({ kind: 'step' as const, step }),
      (error: unknown) => ({ kind: 'error' as const, error }),
    );
    const outcome = await Promise.race([nextPromise, aborted]);
    signal.removeEventListener('abort', onAbort);
    if (outcome.kind === 'abort' || signal.aborted || shouldStop()) {
      await iterator.return?.();
      return;
    }
    if (outcome.kind === 'error') {
      onError(outcome.error);
      return;
    }
    if (outcome.step.done) {
      onDone();
      return;
    }
    onValue(outcome.step.value);
  }
}

/** Outbound secondary WebSocket client: authenticates with the token file, sends `hello`, answers `ping`, and reconnects. */
export function createNodeLink({
  nodeId,
  primaryUrl,
  tokenPath,
  reconnectMs = DEFAULT_RECONNECT_MS,
  probeRetryMs = DEFAULT_PROBE_RETRY_MS,
  hubVersion = '1.0.0',
  buildId = 'unknown',
  capabilities,
  modules = [],
  allowedModules,
  remotePolicy,
  router,
  baseContext,
  onNotify,
  onPill,
  onStatusChange,
  llmFetch = fetch,
  llmGate = createLlmGate(),
  probeLocalLlm,
  log = silentLog,
  connectSocket = (url, init) => new NodeWebSocket(url, init),
}: {
  nodeId: string;
  primaryUrl: string;
  tokenPath: string;
  reconnectMs?: number;
  probeRetryMs?: number;
  hubVersion?: string;
  buildId?: string;
  capabilities?: readonly string[];
  modules?: readonly PeerModuleInfo[];
  allowedModules?: readonly string[];
  remotePolicy?: RemotePolicy;
  router?: AnyRouter;
  baseContext?: Omit<Context, 'client' | 'remoteAddress'>;
  onNotify?: (notification: DesktopNotification) => void | Promise<void>;
  onPill?: (frame: DesktopPill) => void;
  onStatusChange?: (connected: boolean) => void;
  llmFetch?: typeof fetch;
  llmGate?: LlmGate;
  probeLocalLlm?: () => Promise<boolean>;
  log?: NodeHubLog;
  connectSocket?: NodeSocketFactory;
}) {
  const wsUrl = buildNodeWsUrl(primaryUrl);
  const resolvedCapabilities = capabilities ?? capabilitiesForModules(modules);
  const resolvedAllowedModules: ReadonlySet<string> = allowedModules
    ? new Set(allowedModules)
    : DESKTOP_CAPABILITY_MODULES;

  let stopped = true;
  let sessionGeneration = 0;
  let token: string | null = null;
  let probedLocalLlm = false;
  let socket: NodeClientSocket | null = null;
  let connected = false;

  function setConnected(next: boolean) {
    if (connected === next) return;
    connected = next;
    onStatusChange?.(next);
  }
  let reconnectTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let probeTimer: NodeJS.Timeout | undefined;
  const inFlight = new Map<string, AbortController>();
  const pendingAssistant = new Map<
    string,
    {
      timer: NodeJS.Timeout;
      startedAt: number;
      resolve: (answer: AssistantAnswer) => void;
      reject: (error: unknown) => void;
      cleanupSignal?: () => void;
    }
  >();
  const subscriptions = new Map<string, AbortController>();
  let pendingSearch: {
    reqId: string;
    timer: NodeJS.Timeout;
    startedAt: number;
    resolve: (rows: SearchBarRow[]) => void;
    reject: (error: unknown) => void;
    cleanupSignal?: () => void;
  } | null = null;
  const pendingBar = new Map<
    string,
    {
      path: string;
      timer: NodeJS.Timeout;
      startedAt: number;
      resolve: (data: unknown) => void;
      reject: (error: unknown) => void;
      cleanupSignal?: () => void;
    }
  >();
  let caelestiaAbort: AbortController | null = null;

  function abortInFlight() {
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
  }

  function rejectPendingAssistant() {
    for (const [reqId, entry] of pendingAssistant) {
      pendingAssistant.delete(reqId);
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      log.warn(
        { nodeId, outcome: 'offline', durationMs: Date.now() - entry.startedAt },
        'Forwarded assistant-ask failed',
      );
      entry.reject(new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Primary node offline' }));
    }
  }

  function abortSubscriptions() {
    for (const controller of subscriptions.values()) controller.abort();
    subscriptions.clear();
  }

  function abortCaelestia() {
    caelestiaAbort?.abort();
    caelestiaAbort = null;
  }

  function rejectPendingSearch(error: unknown, outcome: 'offline' | 'cancelled', sendCancel: boolean) {
    const entry = pendingSearch;
    if (!entry) return;
    pendingSearch = null;
    clearTimeout(entry.timer);
    entry.cleanupSignal?.();
    if (sendCancel && socket) sendFrame(socket, { t: 'cancel', reqId: entry.reqId });
    log.info({ nodeId, outcome, durationMs: Date.now() - entry.startedAt }, 'Forwarded search-ask');
    entry.reject(error);
  }

  function rejectPendingBar() {
    for (const [reqId, entry] of pendingBar) {
      pendingBar.delete(reqId);
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      log.warn(
        { nodeId, path: entry.path, outcome: 'offline', durationMs: Date.now() - entry.startedAt },
        'Forwarded bar-ask failed',
      );
      entry.reject(peerOffline());
    }
  }

  function abortAllWork() {
    abortInFlight();
    rejectPendingAssistant();
    rejectPendingSearch(peerOffline(), 'offline', false);
    rejectPendingBar();
    abortSubscriptions();
    abortCaelestia();
  }

  function sendFrame(ws: NodeClientSocket, frame: { t: string; reqId?: string; [key: string]: unknown }): boolean {
    if (stopped || socket !== ws || ws.readyState !== WS_OPEN) return false;
    try {
      const text = JSON.stringify(frame);
      if (Buffer.byteLength(text) > MAX_FRAME_BYTES) {
        log.warn({ nodeId, frame: frame.t }, 'Node link frame too large; not sent');
        if (frame.t !== 'res' && frame.t !== 'llm-res') return false;
        const { t: type, reqId } = frame;
        return sendFrame(ws, { t: type, reqId, ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Response too large' });
      }
      ws.send(text);
      return true;
    } catch (error) {
      log.warn({ err: error, nodeId }, 'Failed to send node link frame');
      return false;
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  }

  function clearHeartbeatTimer() {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== undefined) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (stopped) return;
      connect();
    }, reconnectMs).unref();
  }

  function clearProbeTimer() {
    if (probeTimer) {
      clearTimeout(probeTimer);
      probeTimer = undefined;
    }
  }

  /** Re-probes until the local LLM answers, then reconnects so the next hello carries local-llm. */
  function scheduleProbeRetry(gen: number, probe: () => Promise<boolean>) {
    probeTimer = setTimeout(() => {
      probeTimer = undefined;
      void probe()
        .catch(() => false)
        .then((ready) => {
          if (stopped || gen !== sessionGeneration) return;
          if (!ready) {
            scheduleProbeRetry(gen, probe);
            return;
          }
          probedLocalLlm = true;
          log.info({ nodeId }, 'Local LLM ready, announcing it to the primary');
          const ws = socket;
          if (!ws) return;
          // Same detach as the heartbeat timeout: the close event must not schedule a second reconnect.
          socket = null;
          setConnected(false);
          clearHeartbeatTimer();
          abortAllWork();
          try {
            ws.close(1000, 'Local LLM ready');
          } catch {
            // Ignore close failures on an already dead transport.
          }
          scheduleReconnect();
        });
    }, probeRetryMs).unref();
  }

  function resetHeartbeatTimer(ws: NodeClientSocket) {
    clearHeartbeatTimer();
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = undefined;
      if (stopped || socket !== ws) return;
      log.warn({ nodeId }, 'Node link heartbeat timed out');
      // Detach before closing so a synchronous or delayed close event cannot schedule a second timer.
      socket = null;
      setConnected(false);
      abortAllWork();
      try {
        ws.close(4000, 'Heartbeat timeout');
      } catch {
        // Ignore close failures on an already dead transport.
      }
      scheduleReconnect();
    }, HEARTBEAT_DEAD_MS).unref();
  }

  function connect() {
    if (stopped || !token) return;
    clearReconnectTimer();
    clearHeartbeatTimer();

    const ws = connectSocket(wsUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    socket = ws;

    ws.addEventListener('open', () => {
      if (stopped || socket !== ws) return;
      const advertisedCapabilities = probedLocalLlm
        ? [...new Set([...resolvedCapabilities, 'local-llm'])]
        : [...resolvedCapabilities];
      const effectivePolicy = remotePolicy ?? baseContext?.config.server.remotePolicy;
      const hello: HelloFrame = {
        t: 'hello',
        nodeId,
        protocol: NODE_PROTOCOL,
        hubVersion,
        buildId,
        nowMs: Date.now(),
        role: 'secondary',
        capabilities: advertisedCapabilities,
        modules: [...modules],
        ...(effectivePolicy !== undefined && {
          remotePolicy: {
            allowDanger: effectivePolicy.allowDanger,
            denyActions: [...effectivePolicy.denyActions],
            ...(effectivePolicy.allowModules !== undefined && { allowModules: [...effectivePolicy.allowModules] }),
          },
        }),
      };
      ws.send(JSON.stringify(hello));
      setConnected(true);
      resetHeartbeatTimer(ws);
      void startCaelestiaPush(ws);
    });

    async function startCaelestiaPush(ws: NodeClientSocket) {
      if (!router || !baseContext || !modules.some((mod) => mod.name === 'theme' && mod.status === 'on')) return;
      abortCaelestia();
      const controller = new AbortController();
      caelestiaAbort = controller;
      let lastJson: string | undefined;
      try {
        const result = await callTRPCProcedure({
          router,
          path: 'theme.onCaelestia',
          type: 'subscription',
          ctx: {
            ...baseContext,
            client: mapForwardedCaller({ kind: 'owner' }),
            agentRequest: undefined,
            remoteAddress: '',
          },
          getRawInput: async () => undefined,
          signal: controller.signal,
          batchIndex: 0,
        });
        if (controller.signal.aborted || stopped || socket !== ws || ws.readyState !== WS_OPEN) {
          if (isAsyncIterable(result)) await result[Symbol.asyncIterator]().return?.();
          return;
        }
        if (!isAsyncIterable(result)) {
          log.warn({ nodeId }, 'Caelestia subscription did not return an async iterable');
          return;
        }
        await consumeAsyncIterable(
          result[Symbol.asyncIterator](),
          controller.signal,
          () => stopped || socket !== ws || ws.readyState !== WS_OPEN,
          (value) => {
            const parsed = themeValuesSchema.nullable().safeParse(value === undefined ? null : value);
            if (!parsed.success) {
              log.warn({ nodeId }, 'Ignoring invalid Caelestia value from local subscription');
              return;
            }
            const nextJson = JSON.stringify(parsed.data);
            if (nextJson === lastJson) return;
            lastJson = nextJson;
            sendFrame(ws, { t: 'caelestia', scheme: parsed.data });
          },
          (error) => {
            log.warn({ err: error, nodeId }, 'Local Caelestia subscription errored');
          },
          () => {},
        );
      } catch (error) {
        if (!controller.signal.aborted) {
          log.warn({ err: error, nodeId }, 'Failed to start local Caelestia subscription');
        }
      } finally {
        if (caelestiaAbort === controller) caelestiaAbort = null;
      }
    }

    function sendLlmChunks(ws: NodeClientSocket, reqId: string, text: string) {
      for (let offset = 0; offset < text.length; offset += MAX_LLM_CHUNK_CHARS) {
        if (stopped || socket !== ws || ws.readyState !== WS_OPEN) return;
        sendFrame(ws, {
          t: 'llm-chunk',
          reqId,
          chunk: text.slice(offset, offset + MAX_LLM_CHUNK_CHARS),
        });
      }
    }

    async function executeLlmFetch(
      ws: NodeClientSocket,
      frame: Extract<PrimaryFrame, { t: 'llm-fetch' }>,
      urlName: string,
      controller: AbortController,
    ) {
      if (controller.signal.aborted || stopped || socket !== ws || ws.readyState !== WS_OPEN) {
        if (inFlight.get(frame.reqId) === controller) inFlight.delete(frame.reqId);
        return;
      }
      const startedAt = Date.now();
      const headers = frame.contentType ? { 'content-type': frame.contentType } : undefined;
      const runCall = (signal: AbortSignal) =>
        llmFetch(frame.url, {
          method: frame.method,
          headers,
          body: frame.method === 'POST' ? frame.body : undefined,
          signal,
        });
      try {
        const res = await llmGate(
          (gateSignal) => {
            // Cancelled while it waited in the queue: the model must not start it.
            controller.signal.throwIfAborted();
            return runCall(AbortSignal.any([controller.signal, gateSignal]));
          },
          { timeoutMs: 120_000 },
        );
        if (isStreamingLlmBody(frame.body) && res.ok && res.body) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          const onAbort = () => {
            void reader.cancel().catch(() => undefined);
          };
          controller.signal.addEventListener('abort', onAbort, { once: true });
          if (controller.signal.aborted) onAbort();
          try {
            while (!controller.signal.aborted) {
              if (stopped || socket !== ws || ws.readyState !== WS_OPEN) break;
              const { done, value } = await reader.read();
              if (done) break;
              const text = decoder.decode(value, { stream: true });
              if (text.length > 0 && !controller.signal.aborted) {
                sendLlmChunks(ws, frame.reqId, text);
              }
            }
            const tail = decoder.decode();
            if (tail.length > 0 && !controller.signal.aborted) {
              sendLlmChunks(ws, frame.reqId, tail);
            }
          } finally {
            controller.signal.removeEventListener('abort', onAbort);
            reader.releaseLock();
          }
          if (controller.signal.aborted || stopped || socket !== ws || ws.readyState !== WS_OPEN) return;
          const contentType = res.headers.get('content-type') ?? undefined;
          log.info({ nodeId, urlName, status: res.status, durationMs: Date.now() - startedAt }, 'Forwarded llm-fetch');
          sendFrame(ws, {
            t: 'llm-res',
            reqId: frame.reqId,
            ok: true,
            status: res.status,
            ...(contentType ? { contentType } : {}),
            body: '',
          });
          return;
        }
        const body = await res.text();
        if (controller.signal.aborted) return;
        const contentType = res.headers.get('content-type') ?? undefined;
        log.info({ nodeId, urlName, status: res.status, durationMs: Date.now() - startedAt }, 'Forwarded llm-fetch');
        sendFrame(ws, {
          t: 'llm-res',
          reqId: frame.reqId,
          ok: true,
          status: res.status,
          ...(contentType ? { contentType } : {}),
          body,
        });
      } catch {
        if (controller.signal.aborted) return;
        log.warn({ nodeId, urlName, durationMs: Date.now() - startedAt }, 'Forwarded llm-fetch failed');
        sendFrame(ws, {
          t: 'llm-res',
          reqId: frame.reqId,
          ok: false,
          code: 'BAD_GATEWAY',
          message: 'Local LLM request failed',
        });
      } finally {
        if (inFlight.get(frame.reqId) === controller) inFlight.delete(frame.reqId);
      }
    }

    async function executeRequest(
      ws: NodeClientSocket,
      frame: Extract<PrimaryFrame, { t: 'req' }>,
      controller: AbortController,
    ) {
      if (!router || !baseContext) {
        if (!controller.signal.aborted) {
          sendFrame(ws, {
            t: 'res',
            reqId: frame.reqId,
            ok: false,
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Node router not configured',
          });
        }
        if (inFlight.get(frame.reqId) === controller) inFlight.delete(frame.reqId);
        return;
      }
      const policy = checkRemotePolicy({
        path: frame.path,
        kind: frame.kind,
        router,
        allowedModules: resolvedAllowedModules,
        policy: remotePolicy ?? baseContext.config.server.remotePolicy,
        pcCaller: frame.caller.kind === 'pc',
      });
      if (!policy.allowed) {
        if (!controller.signal.aborted) {
          sendFrame(ws, {
            t: 'res',
            reqId: frame.reqId,
            ok: false,
            code: 'FORBIDDEN',
            message: policy.reason,
          });
        }
        if (inFlight.get(frame.reqId) === controller) inFlight.delete(frame.reqId);
        return;
      }
      try {
        const result = await callTRPCProcedure({
          router,
          path: frame.path,
          type: frame.kind,
          ctx: { ...baseContext, client: mapForwardedCaller(frame.caller), agentRequest: undefined, remoteAddress: '' },
          // shortcut: paired with node-hub undefined->null mapping under strictObject req schema.
          getRawInput: async () => (frame.input === null ? undefined : frame.input),
          signal: controller.signal,
          batchIndex: 0,
        });
        if (controller.signal.aborted) return;
        sendFrame(ws, { t: 'res', reqId: frame.reqId, ok: true, data: result === undefined ? null : result });
      } catch (error) {
        if (controller.signal.aborted) return;
        const trpcError = getTRPCErrorFromUnknown(error);
        sendFrame(ws, {
          t: 'res',
          reqId: frame.reqId,
          ok: false,
          code: trpcError.code,
          message: trpcError.message,
        });
      } finally {
        if (inFlight.get(frame.reqId) === controller) inFlight.delete(frame.reqId);
      }
    }

    async function executeSubscription(
      ws: NodeClientSocket,
      frame: Extract<PrimaryFrame, { t: 'sub-start' }>,
      controller: AbortController,
    ) {
      if (!router || !baseContext) {
        if (!controller.signal.aborted) {
          sendFrame(ws, {
            t: 'sub-end',
            subId: frame.subId,
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Node router not configured',
          });
        }
        if (subscriptions.get(frame.subId) === controller) subscriptions.delete(frame.subId);
        return;
      }
      const policy = checkRemotePolicy({
        path: frame.path,
        kind: 'subscription',
        router,
        allowedModules: resolvedAllowedModules,
        policy: remotePolicy ?? baseContext.config.server.remotePolicy,
        pcCaller: frame.caller?.kind === 'pc',
      });
      if (!policy.allowed) {
        if (!controller.signal.aborted) {
          sendFrame(ws, {
            t: 'sub-end',
            subId: frame.subId,
            code: 'FORBIDDEN',
            message: policy.reason,
          });
        }
        if (subscriptions.get(frame.subId) === controller) subscriptions.delete(frame.subId);
        return;
      }

      try {
        const result = await callTRPCProcedure({
          router,
          path: frame.path,
          type: 'subscription',
          // Upstream subscriptions always run under least-privilege deck scope.
          ctx: {
            ...baseContext,
            client: mapForwardedCaller(frame.caller ?? { kind: 'device', scope: 'deck' }),
            agentRequest: undefined,
            remoteAddress: '',
          },
          getRawInput: async () => undefined,
          signal: controller.signal,
          batchIndex: 0,
        });

        if (controller.signal.aborted || stopped || socket !== ws || ws.readyState !== WS_OPEN) {
          if (isAsyncIterable(result)) await result[Symbol.asyncIterator]().return?.();
          return;
        }

        if (!isAsyncIterable(result)) {
          sendFrame(ws, {
            t: 'sub-end',
            subId: frame.subId,
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Subscription did not return an async iterable',
          });
          return;
        }

        await consumeAsyncIterable(
          result[Symbol.asyncIterator](),
          controller.signal,
          () => stopped || socket !== ws || ws.readyState !== WS_OPEN,
          (value) => {
            const data = value === undefined ? null : value;
            if (sendFrame(ws, { t: 'sub-data', subId: frame.subId, data })) return;
            // Too large to send: say so and stop, or whoever is listening waits forever. On a closed socket this is a no-op.
            const message = 'Response too large';
            sendFrame(ws, { t: 'sub-end', subId: frame.subId, code: 'PAYLOAD_TOO_LARGE', message });
            controller.abort();
          },
          (error) => {
            const trpcError = getTRPCErrorFromUnknown(error);
            sendFrame(ws, {
              t: 'sub-end',
              subId: frame.subId,
              code: trpcError.code,
              message: trpcError.message,
            });
          },
          () => {
            sendFrame(ws, { t: 'sub-end', subId: frame.subId });
          },
        );
      } catch (error) {
        if (controller.signal.aborted) return;
        const trpcError = getTRPCErrorFromUnknown(error);
        sendFrame(ws, {
          t: 'sub-end',
          subId: frame.subId,
          code: trpcError.code,
          message: trpcError.message,
        });
      } finally {
        if (subscriptions.get(frame.subId) === controller) subscriptions.delete(frame.subId);
      }
    }

    ws.addEventListener('message', (event) => {
      if (stopped || socket !== ws) return;
      const bytes = messageByteLength(event.data);
      if (bytes === null || bytes > MAX_FRAME_BYTES) {
        log.warn({ nodeId }, 'Invalid or oversized frame from primary node');
        ws.close(4400, 'Frame too large');
        return;
      }
      const frame = parsePrimaryFrame(event.data);
      if (!frame) {
        log.warn({ nodeId }, 'Invalid frame from primary node');
        ws.close(4400, 'Invalid frame');
        return;
      }
      if (frame.t === 'ping') {
        sendFrame(ws, { t: 'pong' });
        resetHeartbeatTimer(ws);
        return;
      }
      if (frame.t === 'cancel') {
        const controller = inFlight.get(frame.reqId);
        if (controller) {
          controller.abort();
          inFlight.delete(frame.reqId);
        }
        return;
      }
      if (frame.t === 'req') {
        const controller = new AbortController();
        inFlight.set(frame.reqId, controller);
        void executeRequest(ws, frame, controller);
        return;
      }
      if (frame.t === 'llm-fetch') {
        const validation = validateLlmFetchRequest({ url: frame.url, method: frame.method, body: frame.body });
        if (!validation.ok) {
          log.warn({ nodeId, urlName: 'unknown', reason: validation.message }, 'Refused invalid llm-fetch frame');
          sendFrame(ws, {
            t: 'llm-res',
            reqId: frame.reqId,
            ok: false,
            code: validation.code,
            message: validation.message,
          });
          return;
        }
        const controller = new AbortController();
        inFlight.set(frame.reqId, controller);
        void executeLlmFetch(ws, frame, validation.urlName, controller);
        return;
      }
      if (frame.t === 'sub-start') {
        const existing = subscriptions.get(frame.subId);
        if (existing) {
          existing.abort();
          subscriptions.delete(frame.subId);
        }
        const controller = new AbortController();
        subscriptions.set(frame.subId, controller);
        void executeSubscription(ws, frame, controller);
        return;
      }
      if (frame.t === 'notify') {
        if (!onNotify) return;
        void Promise.resolve()
          .then(() => onNotify({ title: frame.title, body: frame.body, sound: frame.sound }))
          .catch((err: unknown) => {
            log.warn({ err, nodeId }, 'Desktop notification handler failed');
          });
        return;
      }
      if (frame.t === 'pill') {
        onPill?.({ pill: frame.pill, sentAtMs: frame.sentAtMs });
        return;
      }
      if (frame.t === 'sub-stop') {
        const controller = subscriptions.get(frame.subId);
        if (controller) {
          subscriptions.delete(frame.subId);
          controller.abort();
        }
        return;
      }
      if (frame.t === 'assistant-res') {
        const entry = pendingAssistant.get(frame.reqId);
        if (!entry) return;
        pendingAssistant.delete(frame.reqId);
        clearTimeout(entry.timer);
        entry.cleanupSignal?.();
        const durationMs = Date.now() - entry.startedAt;
        if (frame.ok) {
          log.info({ nodeId, outcome: 'ok', durationMs }, 'Forwarded assistant-ask');
          entry.resolve(frame.answer);
          return;
        }
        log.warn({ nodeId, outcome: 'error', code: frame.code, durationMs }, 'Forwarded assistant-ask');
        entry.reject(receivedError(frame.code, frame.message));
        return;
      }
      if (frame.t === 'search-res') {
        const entry = pendingSearch;
        if (!entry || entry.reqId !== frame.reqId) return;
        pendingSearch = null;
        clearTimeout(entry.timer);
        entry.cleanupSignal?.();
        const durationMs = Date.now() - entry.startedAt;
        if (frame.ok) {
          log.info({ nodeId, outcome: 'ok', durationMs, count: frame.rows.length }, 'Forwarded search-ask');
          entry.resolve(frame.rows);
          return;
        }
        log.warn({ nodeId, outcome: 'error', code: frame.code, durationMs }, 'Forwarded search-ask');
        entry.reject(receivedError(frame.code, frame.message));
        return;
      }
      if (frame.t === 'bar-res') {
        const entry = pendingBar.get(frame.reqId);
        if (!entry) return;
        pendingBar.delete(frame.reqId);
        clearTimeout(entry.timer);
        entry.cleanupSignal?.();
        const durationMs = Date.now() - entry.startedAt;
        if (frame.ok) {
          log.info({ nodeId, path: entry.path, outcome: 'ok', durationMs }, 'Forwarded bar-ask');
          entry.resolve(frame.data);
          return;
        }
        log.warn({ nodeId, path: entry.path, outcome: 'error', code: frame.code, durationMs }, 'Forwarded bar-ask');
        entry.reject(receivedError(frame.code, frame.message));
      }
    });

    ws.addEventListener('error', () => {
      if (stopped || socket !== ws) return;
      log.warn({ nodeId }, 'Node link WebSocket error');
    });

    ws.addEventListener('close', (event) => {
      if (socket !== ws) return;
      socket = null;
      setConnected(false);
      clearHeartbeatTimer();
      abortAllWork();
      if (stopped) return;
      if (event.code === 4401) {
        stopped = true;
        token = null;
        log.error({ nodeId, code: event.code }, 'Node link rejected: token revoked or expired');
        return;
      }
      if (event.code === 4409) {
        stopped = true;
        log.error({ nodeId, code: event.code }, 'Node link rejected: protocol or version mismatch');
        return;
      }
      scheduleReconnect();
    });
  }

  async function start(): Promise<boolean> {
    if (!stopped) return true;
    sessionGeneration += 1;
    const gen = sessionGeneration;
    clearReconnectTimer();
    clearHeartbeatTimer();

    const read = await readNodeTokenFile(tokenPath);
    if (gen !== sessionGeneration) return false;
    if (!read.ok) {
      log.error({ nodeId }, read.message);
      stopped = true;
      return false;
    }

    let hasLocalLlm = false;
    if (probeLocalLlm) {
      try {
        hasLocalLlm = await probeLocalLlm();
      } catch {
        hasLocalLlm = false;
      }
      if (gen !== sessionGeneration) return false;
    }
    probedLocalLlm = hasLocalLlm;
    clearProbeTimer();
    if (probeLocalLlm && !hasLocalLlm) scheduleProbeRetry(gen, probeLocalLlm);

    token = read.token;
    stopped = false;
    connect();
    return true;
  }

  function stop() {
    sessionGeneration += 1;
    stopped = true;
    setConnected(false);
    clearReconnectTimer();
    clearHeartbeatTimer();
    clearProbeTimer();
    abortAllWork();
    const current = socket;
    socket = null;
    if (current) {
      try {
        current.close(1000, 'Node link stopped');
      } catch {
        // Ignore close errors during shutdown.
      }
    }
  }

  function isConnected(): boolean {
    return !stopped && socket !== null && socket.readyState === WS_OPEN;
  }

  function askAssistant(text: string, signal?: AbortSignal): Promise<AssistantAnswer> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'),
      );
    }
    const ws = socket;
    if (stopped || !ws || ws.readyState !== WS_OPEN) {
      return Promise.reject(new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Primary node offline' }));
    }
    const reqId = randomUUID();
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (!pendingAssistant.delete(reqId)) return;
        if (timer) clearTimeout(timer);
        sendFrame(ws, { t: 'cancel', reqId });
        log.info({ nodeId, outcome: 'cancelled', durationMs: Date.now() - startedAt }, 'Forwarded assistant-ask');
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException('The operation was aborted.', 'AbortError'),
        );
      };
      const cleanupSignal = signal
        ? () => {
            signal.removeEventListener('abort', onAbort);
          }
        : undefined;
      timer = setTimeout(() => {
        if (!pendingAssistant.delete(reqId)) return;
        cleanupSignal?.();
        sendFrame(ws, { t: 'cancel', reqId });
        log.warn({ nodeId, outcome: 'timeout', durationMs: Date.now() - startedAt }, 'Forwarded assistant-ask');
        reject(new TRPCError({ code: 'TIMEOUT', message: 'Primary assistant request timed out' }));
      }, ASSISTANT_ASK_TIMEOUT_MS);
      timer.unref();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      pendingAssistant.set(reqId, { timer, startedAt, resolve, reject, cleanupSignal });
      if (!sendFrame(ws, { t: 'assistant-ask', reqId, text })) {
        pendingAssistant.delete(reqId);
        clearTimeout(timer);
        cleanupSignal?.();
        log.warn({ nodeId, outcome: 'offline', durationMs: Date.now() - startedAt }, 'Forwarded assistant-ask');
        reject(new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Primary node offline' }));
      }
    });
  }

  function searchBar(query: string, signal?: AbortSignal): Promise<SearchBarRow[]> {
    rejectPendingSearch(new DOMException('Superseded by newer search', 'AbortError'), 'cancelled', true);
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'),
      );
    }
    const ws = socket;
    if (stopped || !ws || ws.readyState !== WS_OPEN) {
      return Promise.reject(peerOffline());
    }
    const reqId = randomUUID();
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (pendingSearch?.reqId !== reqId) return;
        const reason =
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException('The operation was aborted.', 'AbortError');
        rejectPendingSearch(reason, 'cancelled', true);
      };
      const cleanupSignal = signal
        ? () => {
            signal.removeEventListener('abort', onAbort);
          }
        : undefined;
      timer = setTimeout(() => {
        if (pendingSearch?.reqId !== reqId) return;
        pendingSearch = null;
        cleanupSignal?.();
        sendFrame(ws, { t: 'cancel', reqId });
        log.warn({ nodeId, outcome: 'timeout', durationMs: Date.now() - startedAt }, 'Forwarded search-ask');
        reject(new TRPCError({ code: 'TIMEOUT', message: 'Primary search request timed out' }));
      }, SEARCH_ASK_TIMEOUT_MS);
      timer.unref();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      pendingSearch = { reqId, timer, startedAt, resolve, reject, cleanupSignal };
      if (!sendFrame(ws, { t: 'search-ask', reqId, query })) {
        pendingSearch = null;
        clearTimeout(timer);
        cleanupSignal?.();
        log.warn({ nodeId, outcome: 'offline', durationMs: Date.now() - startedAt }, 'Forwarded search-ask');
        reject(peerOffline());
      }
    });
  }

  function barCall(path: string, input?: unknown, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'),
      );
    }
    if (input !== undefined && !fitsBarJsonBytes(input)) {
      log.warn({ nodeId, path, outcome: 'error', code: 'PAYLOAD_TOO_LARGE', durationMs: 0 }, 'Forwarded bar-ask');
      return Promise.reject(new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'Input too large' }));
    }
    const ws = socket;
    if (stopped || !ws || ws.readyState !== WS_OPEN) {
      return Promise.reject(peerOffline());
    }
    const reqId = randomUUID();
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (!pendingBar.delete(reqId)) return;
        if (timer) clearTimeout(timer);
        sendFrame(ws, { t: 'cancel', reqId });
        log.info({ nodeId, path, outcome: 'cancelled', durationMs: Date.now() - startedAt }, 'Forwarded bar-ask');
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException('The operation was aborted.', 'AbortError'),
        );
      };
      const cleanupSignal = signal
        ? () => {
            signal.removeEventListener('abort', onAbort);
          }
        : undefined;
      timer = setTimeout(() => {
        if (!pendingBar.delete(reqId)) return;
        cleanupSignal?.();
        sendFrame(ws, { t: 'cancel', reqId });
        log.warn({ nodeId, path, outcome: 'timeout', durationMs: Date.now() - startedAt }, 'Forwarded bar-ask');
        reject(new TRPCError({ code: 'TIMEOUT', message: 'Primary bar request timed out' }));
      }, BAR_CALL_TIMEOUT_MS);
      timer.unref();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      pendingBar.set(reqId, { path, timer, startedAt, resolve, reject, cleanupSignal });
      if (!sendFrame(ws, { t: 'bar-ask', reqId, path, ...(input !== undefined ? { input } : {}) })) {
        pendingBar.delete(reqId);
        clearTimeout(timer);
        cleanupSignal?.();
        log.warn({ nodeId, path, outcome: 'offline', durationMs: Date.now() - startedAt }, 'Forwarded bar-ask');
        reject(peerOffline());
      }
    });
  }

  function report(action: string, input?: unknown): boolean {
    const ws = socket;
    if (!ws) return false;
    return sendFrame(ws, { t: 'report', action, ...(input !== undefined && { input }) });
  }

  return { start, stop, isConnected, askAssistant, searchBar, barCall, report };
}

export type NodeLink = ReturnType<typeof createNodeLink>;
