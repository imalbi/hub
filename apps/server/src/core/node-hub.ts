import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { EventEmitter, on } from 'node:events';
import { getTRPCErrorFromUnknown, TRPCError, type AnyProcedure, type AnyRouter } from '@trpc/server';
import { parse as parseSemver } from 'semver';
import { z } from 'zod';
import type { Db } from '../db/index.ts';
import { peers } from '../db/schema.ts';
import { themeValuesSchema, type ThemeValues } from './theme-values.ts';
import type { AssistantAnswer } from './assistant.ts';
import type { NodeRole } from './config-schema.ts';
import { peerOffline, receivedError } from './errors.ts';
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  NODE_PROTOCOL,
  filterSearchBarRows,
  fitsBarJsonBytes,
  parseSecondaryFrame,
  skewFor,
  type ClockSkew,
  type DesktopNotification,
  type DesktopPill,
  type ForwardedCaller,
  type HelloFrame,
  type PeerModuleInfo,
  type PeerRemotePolicy,
  type SearchBarRow,
} from './node-protocol.ts';

const MAX_MANIFEST_BYTES = 8192;
const WS_OPEN = 1;

export type NodeHubLog = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
};

export type NodeSocket = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: 'message', listener: (data: unknown, isBinary?: boolean) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  removeListener(event: 'message', listener: (data: unknown, isBinary?: boolean) => void): unknown;
  removeListener(event: 'error', listener: (error: unknown) => void): unknown;
};

export type AuthenticatedNodePeer = {
  peerId: number;
  nodeId: string;
  expiresAt: number;
};

export type NodePeerState = {
  nodeId: string;
  name: string;
  online: boolean;
  lastSeenAt: number | null;
  expiresAt: number;
  hubVersion: string | null;
  versionDrift: boolean;
  buildId: string | null;
  buildDrift: boolean;
  skew: ClockSkew | null;
  capabilities: string[];
  modules: PeerModuleInfo[];
};

export type RemoteModuleState = {
  online: boolean;
  nodeId: string;
};

export type FallbackStateInfo = {
  since: number;
  replicaAt: number;
};

export type FallbackNoticeInfo = {
  backupDate: string;
  backupFolder: string;
  at: number;
};

export type NodesState = {
  role: NodeRole;
  peers: NodePeerState[];
  remoteModules: Record<string, RemoteModuleState>;
  fallback?: FallbackStateInfo;
  fallbackNotice?: FallbackNoticeInfo;
};

type PeerRuntimeMeta = {
  lastSeenAt: number;
  hubVersion: string;
  versionDrift: boolean;
  buildId: string;
  buildDrift: boolean;
  skew: ClockSkew;
  capabilities: string[];
  modules: PeerModuleInfo[];
  remotePolicy?: PeerRemotePolicy;
};

type PendingRequest = {
  timer: NodeJS.Timeout;
  resolve: (data: unknown) => void;
  reject: (error: TRPCError) => void;
};

type PendingLlmResult = {
  status: number;
  contentType?: string;
  body: string;
};

type PendingLlmRequest = {
  resolve: (result: PendingLlmResult) => void;
  reject: (error: unknown) => void;
  onChunk?: (chunk: string) => void;
  cleanupSignal?: () => void;
};

type AssistantAskHandler = (text: string, signal: AbortSignal) => Promise<AssistantAnswer>;
type SearchBarHandler = (query: string, signal: AbortSignal) => Promise<SearchBarRow[]>;
type BarHandler = (path: string, input: unknown, signal: AbortSignal) => Promise<unknown>;

type ReportTarget = {
  router: AnyRouter;
  invokeAction: (action: string, input?: unknown) => Promise<unknown>;
};

const nodeReportMetaSchema = z.object({ nodeReport: z.literal(true) });

function isProcedure(value: unknown): value is AnyProcedure {
  return typeof value === 'function' && '_def' in value;
}

type DesiredSubscription = {
  id: string;
  moduleName: string;
  capability?: string;
  path: string;
  caller?: ForwardedCaller;
  onData: (data: unknown) => void;
  onError: (error: TRPCError) => void;
  activeSub?: { nodeId: string; subId: string };
};

type ActiveConnection = {
  nodeId: string;
  socket: NodeSocket;
  pingTimer?: NodeJS.Timeout;
  pongTimer?: NodeJS.Timeout;
  pending: Map<string, PendingRequest>;
  pendingLlm: Map<string, PendingLlmRequest>;
  assistantQueue: Promise<void>;
  inFlightAssistant: Map<string, AbortController>;
  inFlightSearch: Map<string, AbortController>;
  inFlightBar: Map<string, AbortController>;
  subscriptions: Map<string, DesiredSubscription>;
  cleanup: () => void;
};

const silentLog: NodeHubLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const storedManifestSchema = z.object({
  hubVersion: z.string(),
  buildId: z.string(),
  capabilities: z.array(z.string()),
  modules: z.array(z.object({ name: z.string(), status: z.string() })),
});

/** Stored manifest capped at 8 KiB: hello fields are bounded, so dropping the module list always fits. */
function capManifestJson(frame: HelloFrame): string {
  const manifest = {
    hubVersion: frame.hubVersion,
    buildId: frame.buildId,
    capabilities: frame.capabilities,
    modules: frame.modules,
  };
  const full = JSON.stringify(manifest);
  if (Buffer.byteLength(full, 'utf8') <= MAX_MANIFEST_BYTES) return full;
  return JSON.stringify({ ...manifest, modules: [] });
}

function parseStoredManifest(raw: string | null): z.infer<typeof storedManifestSchema> | null {
  if (!raw) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = storedManifestSchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

function rawByteLength(raw: unknown): number | null {
  if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8');
  if (Buffer.isBuffer(raw)) return raw.byteLength;
  if (Array.isArray(raw) && raw.every((part) => Buffer.isBuffer(part))) {
    let total = 0;
    for (const part of raw) total += part.byteLength;
    return total;
  }
  if (raw instanceof ArrayBuffer) return raw.byteLength;
  if (ArrayBuffer.isView(raw)) return raw.byteLength;
  return null;
}

/** Resolves the persisted Caelestia scheme path beside a file-backed DB; `:memory:` returns `undefined`. */
export function resolveCaelestiaSchemePath(dbPath: string): string | undefined {
  // SQLite's ':memory:' has dirname '.', so only file-backed databases persist beside their DB file.
  return dbPath === ':memory:' ? undefined : join(dirname(dbPath), 'caelestia-scheme.json');
}

function loadInitialCaelestia(filePath: string | undefined, log: NodeHubLog): ThemeValues | null {
  if (!filePath) return null;
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    log.warn({ err: error, caelestiaPath: filePath }, 'Failed to read persisted Caelestia scheme');
    return null;
  }
  try {
    const parsed = themeValuesSchema.nullable().safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data;
    log.warn({ caelestiaPath: filePath }, 'Ignoring invalid persisted Caelestia scheme');
    return null;
  } catch (error) {
    log.warn({ err: error, caelestiaPath: filePath }, 'Ignoring corrupt persisted Caelestia scheme');
    return null;
  }
}

function requestText(frame: object) {
  const text = JSON.stringify(frame);
  if (Buffer.byteLength(text) > MAX_FRAME_BYTES)
    throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'Request too large for the peer node' });
  return text;
}

const sendError = (error: unknown) => (error instanceof TRPCError ? error : peerOffline(error));

/** Manages paired secondary WebSocket sessions, `hello` validation, clock skew, build drift, and heartbeat liveness. */
export function createNodeHub({
  db,
  role,
  hubVersion = '1.0.0',
  buildId = 'unknown',
  caelestiaPath,
  log = silentLog,
}: {
  db: Db;
  role: NodeRole;
  hubVersion?: string;
  buildId?: string;
  caelestiaPath?: string;
  log?: NodeHubLog;
}) {
  let currentBuildId = buildId;
  let currentCaelestia: ThemeValues | null = loadInitialCaelestia(caelestiaPath, log);
  let currentCaelestiaJson = JSON.stringify(currentCaelestia);
  const active = new Map<string, ActiveConnection>();
  const metaByNode = new Map<string, PeerRuntimeMeta>();
  const desiredSubs = new Map<string, DesiredSubscription>();
  const capabilityListeners = new Map<string, Set<() => void>>();
  let assistantAskHandler: AssistantAskHandler | undefined;
  let searchHandler: SearchBarHandler | undefined;
  let barHandler: BarHandler | undefined;
  let reportTarget: ReportTarget | undefined;
  let currentFallback: FallbackStateInfo | undefined;
  let currentFallbackNotice: FallbackNoticeInfo | undefined;
  let fallbackNoticeDismissHandler: (() => Promise<void>) | undefined;
  const events = new EventEmitter();

  function notify() {
    events.emit('change');
  }

  function emitCapability(capability: string) {
    const listeners = capabilityListeners.get(capability);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch (error) {
        log.warn({ err: error, capability }, 'Capability listener failed');
      }
    }
  }

  function persistCaelestia(json: string) {
    if (!caelestiaPath) return;
    const tmpPath = `${caelestiaPath}.tmp`;
    try {
      mkdirSync(dirname(caelestiaPath), { recursive: true });
      writeFileSync(tmpPath, json, { encoding: 'utf8', flush: true });
      renameSync(tmpPath, caelestiaPath);
    } catch (error) {
      log.warn({ err: error, caelestiaPath }, 'Failed to persist Caelestia scheme');
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure for a missing temp file.
      }
    }
  }

  function setBuildId(nextBuildId: string) {
    currentBuildId = nextBuildId;
  }

  function clearTimers(conn: ActiveConnection) {
    if (conn.pingTimer) {
      clearInterval(conn.pingTimer);
      conn.pingTimer = undefined;
    }
    if (conn.pongTimer) {
      clearTimeout(conn.pongTimer);
      conn.pongTimer = undefined;
    }
  }

  function rejectAllPending(conn: ActiveConnection) {
    for (const [reqId, entry] of conn.pending) {
      clearTimeout(entry.timer);
      conn.pending.delete(reqId);
      entry.reject(peerOffline());
    }
    for (const [reqId, entry] of conn.pendingLlm) {
      conn.pendingLlm.delete(reqId);
      entry.cleanupSignal?.();
      entry.reject(peerOffline());
    }
    for (const [reqId, controller] of conn.inFlightAssistant) {
      conn.inFlightAssistant.delete(reqId);
      controller.abort();
    }
    for (const [reqId, controller] of conn.inFlightSearch) {
      conn.inFlightSearch.delete(reqId);
      controller.abort();
    }
    for (const [reqId, controller] of conn.inFlightBar) {
      conn.inFlightBar.delete(reqId);
      controller.abort();
    }
  }

  function sendFrame(socket: NodeSocket, frame: unknown): boolean {
    if (socket.readyState !== WS_OPEN) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  function matchesPeer(meta: PeerRuntimeMeta, moduleName: string, capability?: string): boolean {
    if (capability && !meta.capabilities.includes(capability)) return false;
    // An empty module name asks for any peer advertising the capability (the PC's microphone is not a module).
    if (moduleName === '' && capability) return true;
    return meta.modules.some(
      (mod) =>
        mod.name === moduleName && (mod.status === 'on' || (capability !== undefined && mod.status === 'primary-node')),
    );
  }

  function attachSubToConnection(entry: DesiredSubscription, conn: ActiveConnection) {
    const subId = randomUUID();
    entry.activeSub = { nodeId: conn.nodeId, subId };
    conn.subscriptions.set(subId, entry);
    if (
      !sendFrame(conn.socket, {
        t: 'sub-start',
        subId,
        path: entry.path,
        ...(entry.caller && { caller: entry.caller }),
      })
    ) {
      conn.subscriptions.delete(subId);
      entry.activeSub = undefined;
      log.warn({ nodeId: conn.nodeId, path: entry.path }, 'Failed to send sub-start frame');
    }
  }

  function detachSubscriptions(conn: ActiveConnection) {
    for (const [subId, entry] of conn.subscriptions) {
      conn.subscriptions.delete(subId);
      if (entry.activeSub?.nodeId === conn.nodeId && entry.activeSub.subId === subId) {
        entry.activeSub = undefined;
      }
    }
  }

  function dropConnection(conn: ActiveConnection, emitChange: boolean) {
    clearTimers(conn);
    rejectAllPending(conn);
    detachSubscriptions(conn);
    conn.cleanup();
    if (active.get(conn.nodeId) === conn) {
      active.delete(conn.nodeId);
      if (emitChange) notify();
    }
  }

  function closeDeadSocket(socket: NodeSocket) {
    if (socket.terminate) socket.terminate();
    else socket.close(4000, 'Heartbeat timeout');
  }

  function attach(peer: AuthenticatedNodePeer, socket: NodeSocket) {
    let welcomed = false;
    let disposed = false;
    let activeConn: ActiveConnection | null = null;

    function disposeListeners() {
      if (disposed) return;
      disposed = true;
      socket.removeListener('message', onMessage);
      socket.removeListener('error', onError);
    }

    function startHeartbeat(conn: ActiveConnection) {
      conn.pingTimer = setInterval(() => {
        if (disposed || socket.readyState !== WS_OPEN) return;
        try {
          socket.send(JSON.stringify({ t: 'ping' }));
        } catch (error) {
          log.warn({ err: error, nodeId: peer.nodeId }, 'Failed to send node heartbeat ping');
          dropConnection(conn, true);
          closeDeadSocket(socket);
          return;
        }
        if (conn.pongTimer) clearTimeout(conn.pongTimer);
        conn.pongTimer = setTimeout(() => {
          conn.pongTimer = undefined;
          if (disposed || active.get(peer.nodeId) !== conn) return;
          log.warn({ nodeId: peer.nodeId }, 'Node heartbeat timed out');
          dropConnection(conn, true);
          closeDeadSocket(socket);
        }, HEARTBEAT_TIMEOUT_MS).unref();
      }, HEARTBEAT_INTERVAL_MS).unref();
    }

    function acceptHello(frame: HelloFrame) {
      if (frame.nodeId !== peer.nodeId) {
        log.warn({ nodeId: peer.nodeId, claimedNodeId: frame.nodeId }, 'Node hello nodeId mismatch');
        disposeListeners();
        socket.close(4400, 'Node ID mismatch');
        return;
      }
      if (frame.protocol !== NODE_PROTOCOL) {
        log.warn({ nodeId: peer.nodeId, protocol: frame.protocol }, 'Node protocol mismatch');
        disposeListeners();
        socket.close(4409, 'Protocol mismatch');
        return;
      }

      const peerVer = parseSemver(frame.hubVersion);
      const localVer = parseSemver(hubVersion);
      if (!peerVer || !localVer) {
        log.warn({ nodeId: peer.nodeId, hubVersion: frame.hubVersion }, 'Node hubVersion is not valid semver');
        disposeListeners();
        socket.close(4400, 'Invalid hubVersion');
        return;
      }
      if (peerVer.major !== localVer.major) {
        log.warn({ nodeId: peer.nodeId, peerVersion: frame.hubVersion, hubVersion }, 'Node major hubVersion mismatch');
        disposeListeners();
        socket.close(4409, 'Version mismatch');
        return;
      }

      const versionDrift = peerVer.version !== localVer.version;
      const buildDrift =
        currentBuildId === 'unknown' || frame.buildId === 'unknown' || frame.buildId !== currentBuildId;
      const now = Date.now();
      const skew = skewFor(frame.nowMs, now);
      welcomed = true;

      // Detach the previous socket first so its close handler does not emit a false offline state.
      const capsBefore = new Set<string>();
      for (const [id, activePeer] of active.entries()) {
        if (activePeer.socket.readyState !== WS_OPEN) continue;
        for (const cap of metaByNode.get(id)?.capabilities ?? []) capsBefore.add(cap);
      }

      const previous = active.get(peer.nodeId);
      if (previous) {
        dropConnection(previous, false);
        previous.socket.close(4408, 'Replaced by newer connection');
      }

      const conn: ActiveConnection = {
        nodeId: peer.nodeId,
        socket,
        pending: new Map(),
        pendingLlm: new Map(),
        assistantQueue: Promise.resolve(),
        inFlightAssistant: new Map(),
        inFlightSearch: new Map(),
        inFlightBar: new Map(),
        subscriptions: new Map(),
        cleanup: disposeListeners,
      };
      activeConn = conn;
      active.set(peer.nodeId, conn);
      const liveMeta: PeerRuntimeMeta = {
        lastSeenAt: now,
        hubVersion: frame.hubVersion,
        versionDrift,
        buildId: frame.buildId,
        buildDrift,
        skew,
        capabilities: [...frame.capabilities],
        modules: [...frame.modules],
        ...(frame.remotePolicy !== undefined && {
          remotePolicy: {
            allowDanger: frame.remotePolicy.allowDanger,
            denyActions: [...frame.remotePolicy.denyActions],
            ...(frame.remotePolicy.allowModules !== undefined && {
              allowModules: [...frame.remotePolicy.allowModules],
            }),
          },
        }),
      };
      metaByNode.set(peer.nodeId, liveMeta);

      try {
        db.update(peers)
          .set({ lastSeenAt: new Date(now), lastManifestJson: capManifestJson(frame) })
          .where(eq(peers.id, peer.peerId))
          .run();
      } catch (error) {
        log.error({ err: error, nodeId: peer.nodeId }, 'Failed to persist peer manifest');
      }

      startHeartbeat(conn);
      for (const entry of desiredSubs.values()) {
        if (entry.activeSub) continue;
        if (!matchesPeer(liveMeta, entry.moduleName, entry.capability)) continue;
        attachSubToConnection(entry, conn);
      }
      notify();
      for (const cap of liveMeta.capabilities) {
        if (capsBefore.has(cap)) continue;
        emitCapability(cap);
      }
    }

    async function executeAssistantAsk(
      conn: ActiveConnection,
      reqId: string,
      text: string,
      controller: AbortController,
    ) {
      if (controller.signal.aborted || active.get(conn.nodeId) !== conn || conn.socket.readyState !== WS_OPEN) {
        if (conn.inFlightAssistant.get(reqId) === controller) conn.inFlightAssistant.delete(reqId);
        return;
      }
      const startedAt = Date.now();
      if (!assistantAskHandler) {
        log.warn({ nodeId: conn.nodeId, outcome: 'unavailable', durationMs: 0 }, 'Handled assistant-ask');
        sendFrame(conn.socket, {
          t: 'assistant-res',
          reqId,
          ok: false,
          code: 'PRECONDITION_FAILED',
          message: 'Assistant unavailable',
        });
        if (conn.inFlightAssistant.get(reqId) === controller) conn.inFlightAssistant.delete(reqId);
        return;
      }
      try {
        const answer = await assistantAskHandler(text, controller.signal);
        if (controller.signal.aborted || active.get(conn.nodeId) !== conn || conn.socket.readyState !== WS_OPEN) {
          log.info(
            { nodeId: conn.nodeId, outcome: 'cancelled', durationMs: Date.now() - startedAt },
            'Handled assistant-ask',
          );
          return;
        }
        log.info({ nodeId: conn.nodeId, outcome: 'ok', durationMs: Date.now() - startedAt }, 'Handled assistant-ask');
        sendFrame(conn.socket, { t: 'assistant-res', reqId, ok: true, answer });
      } catch (error) {
        if (controller.signal.aborted || active.get(conn.nodeId) !== conn || conn.socket.readyState !== WS_OPEN) {
          log.info(
            { nodeId: conn.nodeId, outcome: 'cancelled', durationMs: Date.now() - startedAt },
            'Handled assistant-ask',
          );
          return;
        }
        const trpcError = getTRPCErrorFromUnknown(error);
        log.warn(
          { nodeId: conn.nodeId, outcome: 'error', code: trpcError.code, durationMs: Date.now() - startedAt },
          'Handled assistant-ask',
        );
        sendFrame(conn.socket, {
          t: 'assistant-res',
          reqId,
          ok: false,
          code: trpcError.code,
          message: trpcError.message.slice(0, 300),
        });
      } finally {
        if (conn.inFlightAssistant.get(reqId) === controller) conn.inFlightAssistant.delete(reqId);
      }
    }

    async function executeSearchAsk(conn: ActiveConnection, reqId: string, query: string, controller: AbortController) {
      if (controller.signal.aborted || active.get(conn.nodeId) !== conn || conn.socket.readyState !== WS_OPEN) {
        if (conn.inFlightSearch.get(reqId) === controller) conn.inFlightSearch.delete(reqId);
        return;
      }
      const startedAt = Date.now();
      if (!searchHandler) {
        log.warn({ nodeId: conn.nodeId, outcome: 'unavailable', durationMs: 0 }, 'Handled search-ask');
        sendFrame(conn.socket, {
          t: 'search-res',
          reqId,
          ok: false,
          code: 'PRECONDITION_FAILED',
          message: 'Search unavailable',
        });
        if (conn.inFlightSearch.get(reqId) === controller) conn.inFlightSearch.delete(reqId);
        return;
      }
      try {
        const rawRows = await searchHandler(query, controller.signal);
        if (controller.signal.aborted || active.get(conn.nodeId) !== conn || conn.socket.readyState !== WS_OPEN) {
          log.info(
            { nodeId: conn.nodeId, outcome: 'cancelled', durationMs: Date.now() - startedAt },
            'Handled search-ask',
          );
          return;
        }
        const rows = filterSearchBarRows(rawRows);
        log.info(
          { nodeId: conn.nodeId, outcome: 'ok', durationMs: Date.now() - startedAt, count: rows.length },
          'Handled search-ask',
        );
        sendFrame(conn.socket, { t: 'search-res', reqId, ok: true, rows });
      } catch (error) {
        if (controller.signal.aborted || active.get(conn.nodeId) !== conn || conn.socket.readyState !== WS_OPEN) {
          log.info(
            { nodeId: conn.nodeId, outcome: 'cancelled', durationMs: Date.now() - startedAt },
            'Handled search-ask',
          );
          return;
        }
        const trpcError = getTRPCErrorFromUnknown(error);
        log.warn(
          { nodeId: conn.nodeId, outcome: 'error', code: trpcError.code, durationMs: Date.now() - startedAt },
          'Handled search-ask',
        );
        sendFrame(conn.socket, {
          t: 'search-res',
          reqId,
          ok: false,
          code: trpcError.code,
          message: trpcError.message.slice(0, 300),
        });
      } finally {
        if (conn.inFlightSearch.get(reqId) === controller) conn.inFlightSearch.delete(reqId);
      }
    }

    async function executeBarAsk(
      conn: ActiveConnection,
      reqId: string,
      path: string,
      input: unknown,
      controller: AbortController,
    ) {
      if (controller.signal.aborted || active.get(conn.nodeId) !== conn || conn.socket.readyState !== WS_OPEN) {
        if (conn.inFlightBar.get(reqId) === controller) conn.inFlightBar.delete(reqId);
        return;
      }
      const startedAt = Date.now();
      if (!barHandler) {
        log.warn({ nodeId: conn.nodeId, path, outcome: 'unavailable', durationMs: 0 }, 'Handled bar-ask');
        sendFrame(conn.socket, {
          t: 'bar-res',
          reqId,
          ok: false,
          code: 'PRECONDITION_FAILED',
          message: 'Bar relay unavailable',
        });
        if (conn.inFlightBar.get(reqId) === controller) conn.inFlightBar.delete(reqId);
        return;
      }
      try {
        const data = await barHandler(path, input, controller.signal);
        if (controller.signal.aborted || active.get(conn.nodeId) !== conn || conn.socket.readyState !== WS_OPEN) {
          log.info(
            { nodeId: conn.nodeId, path, outcome: 'cancelled', durationMs: Date.now() - startedAt },
            'Handled bar-ask',
          );
          return;
        }
        if (data !== undefined && !fitsBarJsonBytes(data)) {
          log.warn(
            {
              nodeId: conn.nodeId,
              path,
              outcome: 'error',
              code: 'PAYLOAD_TOO_LARGE',
              durationMs: Date.now() - startedAt,
            },
            'Handled bar-ask',
          );
          sendFrame(conn.socket, {
            t: 'bar-res',
            reqId,
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Response too large',
          });
          return;
        }
        log.info({ nodeId: conn.nodeId, path, outcome: 'ok', durationMs: Date.now() - startedAt }, 'Handled bar-ask');
        sendFrame(conn.socket, { t: 'bar-res', reqId, ok: true, ...(data !== undefined ? { data } : {}) });
      } catch (error) {
        if (controller.signal.aborted || active.get(conn.nodeId) !== conn || conn.socket.readyState !== WS_OPEN) {
          log.info(
            { nodeId: conn.nodeId, path, outcome: 'cancelled', durationMs: Date.now() - startedAt },
            'Handled bar-ask',
          );
          return;
        }
        const trpcError = getTRPCErrorFromUnknown(error);
        // Never log error.message: it may carry action input or response text.
        log.warn(
          { nodeId: conn.nodeId, path, outcome: 'error', code: trpcError.code, durationMs: Date.now() - startedAt },
          'Handled bar-ask',
        );
        sendFrame(conn.socket, {
          t: 'bar-res',
          reqId,
          ok: false,
          code: trpcError.code,
          message: trpcError.message.slice(0, 300),
        });
      } finally {
        if (conn.inFlightBar.get(reqId) === controller) conn.inFlightBar.delete(reqId);
      }
    }

    async function executeReport(nodeId: string, action: string, input: unknown) {
      if (!reportTarget) {
        log.warn({ nodeId, action }, 'Dropped node report: handler unavailable');
        return;
      }
      // oxlint-disable-next-line no-underscore-dangle -- tRPC exposes registered procedures and metadata through _def.
      const procedure: unknown = reportTarget.router._def.procedures[action];
      // oxlint-disable-next-line no-underscore-dangle -- tRPC exposes procedure metadata through _def.
      if (!isProcedure(procedure) || !nodeReportMetaSchema.safeParse(procedure._def.meta).success) {
        log.warn({ nodeId, action }, 'Dropped node report: action not marked nodeReport');
        return;
      }
      try {
        await reportTarget.invokeAction(action, input);
      } catch (error) {
        const trpcError = getTRPCErrorFromUnknown(error);
        log.warn({ nodeId, action, code: trpcError.code }, 'Node report action failed');
      }
    }

    function closeInvalid(reason: string) {
      if (activeConn) dropConnection(activeConn, true);
      else disposeListeners();
      socket.close(4400, reason);
    }

    function onMessage(data: unknown, isBinary = false) {
      if (disposed) return;
      if (isBinary) {
        closeInvalid('Binary frames not supported');
        return;
      }
      const bytes = rawByteLength(data);
      if (bytes === null || bytes > MAX_FRAME_BYTES) {
        closeInvalid('Frame too large');
        return;
      }
      const frame = parseSecondaryFrame(data);
      if (!frame) {
        closeInvalid('Invalid frame');
        return;
      }
      if (!welcomed) {
        if (frame.t !== 'hello') {
          closeInvalid('Expected hello');
          return;
        }
        acceptHello(frame);
        return;
      }
      if (frame.t === 'pong' && activeConn?.pongTimer) {
        clearTimeout(activeConn.pongTimer);
        activeConn.pongTimer = undefined;
        return;
      }
      if (frame.t === 'caelestia') {
        const nextJson = JSON.stringify(frame.scheme);
        if (nextJson === currentCaelestiaJson) return;
        currentCaelestia = frame.scheme;
        currentCaelestiaJson = nextJson;
        persistCaelestia(nextJson);
        events.emit('caelestia');
        return;
      }
      if (frame.t === 'res' && activeConn) {
        const entry = activeConn.pending.get(frame.reqId);
        if (!entry) return;
        clearTimeout(entry.timer);
        activeConn.pending.delete(frame.reqId);
        if (frame.ok) {
          entry.resolve(frame.data);
          return;
        }
        entry.reject(receivedError(frame.code, frame.message));
        return;
      }
      if (frame.t === 'llm-chunk' && activeConn) {
        const entry = activeConn.pendingLlm.get(frame.reqId);
        if (!entry) return;
        entry.onChunk?.(frame.chunk);
        return;
      }
      if (frame.t === 'llm-res' && activeConn) {
        const entry = activeConn.pendingLlm.get(frame.reqId);
        if (!entry) return;
        activeConn.pendingLlm.delete(frame.reqId);
        entry.cleanupSignal?.();
        if (frame.ok) {
          entry.resolve({ status: frame.status, contentType: frame.contentType, body: frame.body });
          return;
        }
        entry.reject(receivedError(frame.code, frame.message));
        return;
      }
      if (frame.t === 'cancel' && activeConn) {
        const controller = activeConn.inFlightAssistant.get(frame.reqId);
        if (controller) {
          activeConn.inFlightAssistant.delete(frame.reqId);
          controller.abort();
        }
        const searchController = activeConn.inFlightSearch.get(frame.reqId);
        if (searchController) {
          activeConn.inFlightSearch.delete(frame.reqId);
          searchController.abort();
        }
        const barController = activeConn.inFlightBar.get(frame.reqId);
        if (barController) {
          activeConn.inFlightBar.delete(frame.reqId);
          barController.abort();
        }
        return;
      }
      if (frame.t === 'assistant-ask' && activeConn) {
        if (activeConn.inFlightAssistant.has(frame.reqId)) return;
        const conn = activeConn;
        const controller = new AbortController();
        conn.inFlightAssistant.set(frame.reqId, controller);
        conn.assistantQueue = conn.assistantQueue.then(() =>
          executeAssistantAsk(conn, frame.reqId, frame.text, controller),
        );
        return;
      }
      if (frame.t === 'search-ask' && activeConn) {
        const conn = activeConn;
        // A newer search on the same link cancels any older one.
        for (const [oldId, oldController] of conn.inFlightSearch) {
          conn.inFlightSearch.delete(oldId);
          oldController.abort();
        }
        const controller = new AbortController();
        conn.inFlightSearch.set(frame.reqId, controller);
        void executeSearchAsk(conn, frame.reqId, frame.query, controller);
        return;
      }
      if (frame.t === 'bar-ask' && activeConn) {
        if (activeConn.inFlightBar.has(frame.reqId)) return;
        const conn = activeConn;
        const controller = new AbortController();
        conn.inFlightBar.set(frame.reqId, controller);
        void executeBarAsk(conn, frame.reqId, frame.path, frame.input, controller);
        return;
      }
      if (frame.t === 'report' && activeConn) {
        void executeReport(activeConn.nodeId, frame.action, frame.input);
        return;
      }
      if (frame.t === 'sub-data' && activeConn) {
        const entry = activeConn.subscriptions.get(frame.subId);
        if (!entry) return;
        entry.onData(frame.data);
        return;
      }
      if (frame.t === 'sub-end' && activeConn) {
        const entry = activeConn.subscriptions.get(frame.subId);
        if (!entry) return;
        activeConn.subscriptions.delete(frame.subId);
        if (entry.activeSub?.nodeId === activeConn.nodeId && entry.activeSub.subId === frame.subId) {
          entry.activeSub = undefined;
        }
        if (frame.code) {
          desiredSubs.delete(entry.id);
          entry.onError(receivedError(frame.code, frame.message ?? 'Upstream subscription ended'));
        }
      }
    }

    function onError(error: unknown) {
      log.warn({ err: error, nodeId: peer.nodeId }, 'Node WebSocket error');
    }

    socket.on('message', onMessage);
    socket.on('error', onError);
    socket.once('close', () => {
      if (activeConn && active.get(peer.nodeId) === activeConn) {
        // While online lastSeenAt is the connect time; once offline it is the last contact.
        const now = Date.now();
        const meta = metaByNode.get(peer.nodeId);
        if (meta) meta.lastSeenAt = now;
        try {
          db.update(peers)
            .set({ lastSeenAt: new Date(now) })
            .where(eq(peers.id, peer.peerId))
            .run();
        } catch (error) {
          log.error({ err: error, nodeId: peer.nodeId }, 'Failed to persist peer last contact');
        }
      }
      if (activeConn) dropConnection(activeConn, true);
      else disposeListeners();
    });
  }

  function fallbackExtras(): Pick<NodesState, 'fallback' | 'fallbackNotice'> {
    return {
      ...(currentFallback ? { fallback: currentFallback } : {}),
      ...(currentFallbackNotice ? { fallbackNotice: currentFallbackNotice } : {}),
    };
  }

  async function state(): Promise<NodesState> {
    if (role !== 'primary') {
      return { role, peers: [], remoteModules: {}, ...fallbackExtras() };
    }
    const rows = db.select().from(peers).orderBy(asc(peers.createdAt), asc(peers.nodeId)).all();
    const localVer = parseSemver(hubVersion);
    const peerStates: NodePeerState[] = [];
    const remoteModules: Record<string, RemoteModuleState> = {};

    for (const row of rows) {
      const conn = active.get(row.nodeId);
      const online = Boolean(conn && conn.socket.readyState === WS_OPEN);
      const liveMeta = metaByNode.get(row.nodeId);
      const stored = liveMeta ? null : parseStoredManifest(row.lastManifestJson);
      const storedVer = stored ? parseSemver(stored.hubVersion) : null;
      const modules = liveMeta?.modules ?? stored?.modules ?? [];

      peerStates.push({
        nodeId: row.nodeId,
        name: row.name,
        online,
        lastSeenAt: liveMeta?.lastSeenAt ?? row.lastSeenAt.getTime(),
        expiresAt: row.expiresAt.getTime(),
        hubVersion: liveMeta?.hubVersion ?? stored?.hubVersion ?? null,
        versionDrift:
          liveMeta?.versionDrift ?? (storedVer && localVer ? storedVer.version !== localVer.version : false),
        buildId: liveMeta?.buildId ?? stored?.buildId ?? null,
        buildDrift:
          liveMeta?.buildDrift ??
          (stored
            ? currentBuildId === 'unknown' || stored.buildId === 'unknown' || stored.buildId !== currentBuildId
            : false),
        skew: liveMeta?.skew ?? null,
        capabilities: liveMeta?.capabilities ?? stored?.capabilities ?? [],
        modules,
      });

      for (const mod of modules) {
        if (mod.status !== 'on') continue;
        const prev = remoteModules[mod.name];
        if (!prev || (!prev.online && online)) {
          remoteModules[mod.name] = { online, nodeId: row.nodeId };
        }
      }
    }

    return { role, peers: peerStates, remoteModules, ...fallbackExtras() };
  }

  async function* subscribe(signal?: AbortSignal): AsyncIterable<NodesState> {
    const initial = await state();
    let lastJson = JSON.stringify(initial);
    yield initial;
    if (signal?.aborted) return;
    try {
      for await (const _ of on(events, 'change', { signal })) {
        const next = await state();
        const nextJson = JSON.stringify(next);
        if (nextJson === lastJson) continue;
        lastJson = nextJson;
        yield next;
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      throw error;
    }
  }

  function revoke(nodeId: string) {
    metaByNode.delete(nodeId);
    const conn = active.get(nodeId);
    if (conn) {
      dropConnection(conn, false);
      conn.socket.close(4401, 'Node revoked');
    }
    notify();
  }

  function findOnlinePeer(moduleName: string, capability?: string): ActiveConnection | null {
    for (const conn of active.values()) {
      if (conn.socket.readyState !== WS_OPEN) continue;
      const meta = metaByNode.get(conn.nodeId);
      if (!meta) continue;
      if (!matchesPeer(meta, moduleName, capability)) continue;
      return conn;
    }
    return null;
  }

  function peerPolicyFor(moduleName: string, capability?: string): PeerRemotePolicy | undefined {
    const conn = findOnlinePeer(moduleName, capability);
    return conn ? metaByNode.get(conn.nodeId)?.remotePolicy : undefined;
  }

  function findCapabilityPeer(capability: string): ActiveConnection | null {
    for (const conn of active.values()) {
      if (conn.socket.readyState !== WS_OPEN) continue;
      if (metaByNode.get(conn.nodeId)?.capabilities.includes(capability)) return conn;
    }
    return null;
  }

  function notifyDesktop(notification: DesktopNotification): boolean {
    const conn = findCapabilityPeer('desktop');
    if (!conn) return false;
    return sendFrame(conn.socket, { t: 'notify', ...notification });
  }

  function sendPill(frame: DesktopPill): boolean {
    const conn = findCapabilityPeer('desktop');
    return conn ? sendFrame(conn.socket, { t: 'pill', ...frame }) : false;
  }

  function llmFetch({
    url,
    method,
    contentType,
    body,
    signal,
    onChunk,
  }: {
    url: string;
    method: 'GET' | 'POST';
    contentType?: string;
    body?: string;
    signal?: AbortSignal;
    onChunk?: (chunk: string) => void;
  }): Promise<PendingLlmResult> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'),
      );
    }
    const conn = findCapabilityPeer('local-llm');
    if (!conn) return Promise.reject(peerOffline());
    const reqId = randomUUID();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!conn.pendingLlm.delete(reqId)) return;
        sendFrame(conn.socket, { t: 'cancel', reqId });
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
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      conn.pendingLlm.set(reqId, { resolve, reject, onChunk, cleanupSignal });
      try {
        conn.socket.send(
          requestText({
            t: 'llm-fetch',
            reqId,
            url,
            method,
            ...(contentType !== undefined && { contentType }),
            ...(body !== undefined && { body }),
          }),
        );
      } catch (error) {
        conn.pendingLlm.delete(reqId);
        cleanupSignal?.();
        reject(sendError(error));
      }
    });
  }

  function caelestia(): ThemeValues | null {
    return currentCaelestia;
  }

  function subscribeCaelestia(listener: () => void): () => void {
    events.on('caelestia', listener);
    return () => {
      events.off('caelestia', listener);
    };
  }

  function onCapability(capability: string, listener: () => void): () => void {
    let listeners = capabilityListeners.get(capability);
    if (!listeners) {
      listeners = new Set();
      capabilityListeners.set(capability, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = capabilityListeners.get(capability);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) capabilityListeners.delete(capability);
    };
  }

  function openSubscription({
    moduleName,
    capability,
    path,
    caller,
    onData,
    onError,
  }: {
    moduleName: string;
    capability?: string;
    path: string;
    caller?: ForwardedCaller;
    onData: (data: unknown) => void;
    onError: (error: TRPCError) => void;
  }): () => void {
    const entry: DesiredSubscription = { id: randomUUID(), moduleName, capability, path, caller, onData, onError };
    desiredSubs.set(entry.id, entry);
    const conn = findOnlinePeer(moduleName, capability);
    if (conn) attachSubToConnection(entry, conn);

    return () => {
      if (!desiredSubs.delete(entry.id)) return;
      const attached = entry.activeSub;
      entry.activeSub = undefined;
      if (!attached) return;
      const current = active.get(attached.nodeId);
      if (!current || !current.subscriptions.delete(attached.subId)) return;
      if (current.socket.readyState === WS_OPEN) {
        if (!sendFrame(current.socket, { t: 'sub-stop', subId: attached.subId })) {
          log.warn({ nodeId: current.nodeId, subId: attached.subId }, 'Failed to send sub-stop frame');
        }
      }
    };
  }

  function request({
    moduleName,
    capability,
    path,
    kind,
    input,
    caller,
    timeoutMs,
  }: {
    moduleName: string;
    capability?: string;
    path: string;
    kind: 'query' | 'mutation';
    input: unknown;
    caller: ForwardedCaller;
    timeoutMs: number;
  }): Promise<unknown> {
    const conn = findOnlinePeer(moduleName, capability);
    if (!conn) return Promise.reject(peerOffline());
    const reqId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!conn.pending.delete(reqId)) return;
        if (conn.socket.readyState === WS_OPEN) {
          try {
            conn.socket.send(JSON.stringify({ t: 'cancel', reqId }));
          } catch (error) {
            log.warn({ err: error, nodeId: conn.nodeId, reqId }, 'Failed to send cancel frame');
          }
        }
        reject(new TRPCError({ code: 'TIMEOUT', message: 'Peer node request timed out' }));
      }, timeoutMs);
      timer.unref();
      conn.pending.set(reqId, { timer, resolve, reject });
      try {
        // shortcut: primaryFrameSchema uses strictObject so omitted undefined input fails parse; upgrade if optional later.
        conn.socket.send(
          requestText({ t: 'req', reqId, path, kind, input: input === undefined ? null : input, caller, timeoutMs }),
        );
      } catch (error) {
        clearTimeout(timer);
        conn.pending.delete(reqId);
        reject(sendError(error));
      }
    });
  }

  function setAssistantAsk(handler: AssistantAskHandler) {
    assistantAskHandler = handler;
  }

  function setSearch(handler: SearchBarHandler) {
    searchHandler = handler;
  }

  function setBar(handler: BarHandler) {
    barHandler = handler;
  }

  function setReportTarget(target: ReportTarget) {
    reportTarget = target;
  }

  function setFallback(next: FallbackStateInfo | undefined) {
    currentFallback = next;
    notify();
  }

  function setFallbackNotice(next: FallbackNoticeInfo | undefined) {
    currentFallbackNotice = next;
    notify();
  }

  function setFallbackNoticeDismiss(handler: () => Promise<void>) {
    fallbackNoticeDismissHandler = handler;
  }

  async function dismissFallbackNotice() {
    await fallbackNoticeDismissHandler?.();
    currentFallbackNotice = undefined;
    notify();
  }

  function close() {
    desiredSubs.clear();
    capabilityListeners.clear();
    const conns = [...active.values()];
    active.clear();
    for (const conn of conns) {
      clearTimers(conn);
      rejectAllPending(conn);
      detachSubscriptions(conn);
      conn.cleanup();
      conn.socket.close(1001, 'Server closing');
    }
  }

  return {
    attach,
    state,
    subscribe,
    revoke,
    setBuildId,
    peerPolicyFor,
    request,
    openSubscription,
    notifyDesktop,
    sendPill,
    llmFetch,
    setAssistantAsk,
    setSearch,
    setBar,
    setReportTarget,
    setFallback,
    setFallbackNotice,
    setFallbackNoticeDismiss,
    dismissFallbackNotice,
    caelestia,
    subscribeCaelestia,
    onCapability,
    close,
  };
}

export type NodeHub = ReturnType<typeof createNodeHub>;
