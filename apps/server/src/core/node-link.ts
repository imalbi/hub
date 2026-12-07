import { WebSocket as NodeWebSocket } from 'node:http';
import { callTRPCProcedure, getTRPCErrorFromUnknown, type AnyRouter } from '@trpc/server';
import type { Client } from './auth.ts';
import type { NodeHubLog } from './node-hub.ts';
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  NODE_PROTOCOL,
  primaryFrameSchema,
  type ForwardedCaller,
  type HelloFrame,
  type PeerModuleInfo,
  type PrimaryFrame,
} from './node-protocol.ts';
import { readNodeTokenFile } from './node-token-file.ts';
import type { Context } from './trpc.ts';

const HEARTBEAT_DEAD_MS = HEARTBEAT_INTERVAL_MS + HEARTBEAT_TIMEOUT_MS;
const DEFAULT_RECONNECT_MS = 5_000;
const CALLER_TTL_MS = 60_000;
const WS_OPEN = 1;
const DESKTOP_CAPABILITY_MODULES = new Set(['audio', 'media', 'system']);

function mapForwardedCaller(caller: ForwardedCaller, now = Date.now()): Client {
  if (caller.kind === 'owner')
    return { kind: 'device', deviceId: 0, expiresAt: now + CALLER_TTL_MS, scope: 'owner-desk' };
  if (caller.kind === 'device') return { kind: 'device', deviceId: 0, expiresAt: now + CALLER_TTL_MS, scope: 'deck' };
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

function messageDataToUtf8(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return null;
}

function parsePrimaryFrame(data: unknown): PrimaryFrame | null {
  const text = messageDataToUtf8(data);
  if (text === null) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = primaryFrameSchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

/** Outbound secondary WebSocket client: authenticates with the token file, sends `hello`, answers `ping`, and reconnects. */
export function createNodeLink({
  nodeId,
  primaryUrl,
  tokenPath,
  reconnectMs = DEFAULT_RECONNECT_MS,
  hubVersion = '1.0.0',
  buildId = 'unknown',
  capabilities,
  modules = [],
  router,
  baseContext,
  log = silentLog,
  connectSocket = (url, init) => new NodeWebSocket(url, init),
}: {
  nodeId: string;
  primaryUrl: string;
  tokenPath: string;
  reconnectMs?: number;
  hubVersion?: string;
  buildId?: string;
  capabilities?: readonly string[];
  modules?: readonly PeerModuleInfo[];
  router?: AnyRouter;
  baseContext?: Omit<Context, 'client' | 'remoteAddress'>;
  log?: NodeHubLog;
  connectSocket?: NodeSocketFactory;
}) {
  const wsUrl = buildNodeWsUrl(primaryUrl);
  const resolvedCapabilities = capabilities ?? capabilitiesForModules(modules);

  let stopped = true;
  let sessionGeneration = 0;
  let token: string | null = null;
  let socket: NodeClientSocket | null = null;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  const inFlight = new Map<string, AbortController>();

  function abortInFlight() {
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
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

  function resetHeartbeatTimer(ws: NodeClientSocket) {
    clearHeartbeatTimer();
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = undefined;
      if (stopped || socket !== ws) return;
      log.warn({ nodeId }, 'Node link heartbeat timed out');
      // Detach before closing so a synchronous or delayed close event cannot schedule a second timer.
      socket = null;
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
      const hello: HelloFrame = {
        t: 'hello',
        nodeId,
        protocol: NODE_PROTOCOL,
        hubVersion,
        buildId,
        nowMs: Date.now(),
        role: 'secondary',
        capabilities: [...resolvedCapabilities],
        modules: [...modules],
      };
      ws.send(JSON.stringify(hello));
      resetHeartbeatTimer(ws);
    });

    async function executeRequest(
      ws: NodeClientSocket,
      frame: Extract<PrimaryFrame, { t: 'req' }>,
      controller: AbortController,
    ) {
      if (!router || !baseContext) {
        if (!controller.signal.aborted && !stopped && socket === ws && ws.readyState === WS_OPEN) {
          ws.send(
            JSON.stringify({
              t: 'res',
              reqId: frame.reqId,
              ok: false,
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Node router not configured',
            }),
          );
        }
        if (inFlight.get(frame.reqId) === controller) inFlight.delete(frame.reqId);
        return;
      }
      try {
        const result = await callTRPCProcedure({
          router,
          path: frame.path,
          type: frame.kind,
          ctx: { ...baseContext, client: mapForwardedCaller(frame.caller), remoteAddress: '' },
          // shortcut: paired with node-hub undefined->null mapping under strictObject req schema.
          getRawInput: async () => (frame.input === null ? undefined : frame.input),
          signal: controller.signal,
          batchIndex: 0,
        });
        if (controller.signal.aborted || stopped || socket !== ws || ws.readyState !== WS_OPEN) return;
        ws.send(JSON.stringify({ t: 'res', reqId: frame.reqId, ok: true, data: result === undefined ? null : result }));
      } catch (error) {
        if (controller.signal.aborted || stopped || socket !== ws || ws.readyState !== WS_OPEN) return;
        const trpcError = getTRPCErrorFromUnknown(error);
        ws.send(
          JSON.stringify({
            t: 'res',
            reqId: frame.reqId,
            ok: false,
            code: trpcError.code,
            message: trpcError.message,
          }),
        );
      } finally {
        if (inFlight.get(frame.reqId) === controller) inFlight.delete(frame.reqId);
      }
    }

    ws.addEventListener('message', (event) => {
      if (stopped || socket !== ws) return;
      const frame = parsePrimaryFrame(event.data);
      if (!frame) {
        log.warn({ nodeId }, 'Invalid frame from primary node');
        ws.close(4400, 'Invalid frame');
        return;
      }
      if (frame.t === 'ping') {
        ws.send(JSON.stringify({ t: 'pong' }));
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
      }
    });

    ws.addEventListener('error', () => {
      if (stopped || socket !== ws) return;
      log.warn({ nodeId }, 'Node link WebSocket error');
    });

    ws.addEventListener('close', (event) => {
      if (socket !== ws) return;
      socket = null;
      clearHeartbeatTimer();
      abortInFlight();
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

    token = read.token;
    stopped = false;
    connect();
    return true;
  }

  function stop() {
    sessionGeneration += 1;
    stopped = true;
    clearReconnectTimer();
    clearHeartbeatTimer();
    abortInFlight();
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

  return { start, stop };
}

export type NodeLink = ReturnType<typeof createNodeLink>;
