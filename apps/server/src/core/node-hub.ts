import { asc, eq } from 'drizzle-orm';
import { EventEmitter, on } from 'node:events';
import { parse as parseSemver } from 'semver';
import { z } from 'zod';
import type { Db } from '../db/index.ts';
import { peers } from '../db/schema.ts';
import type { NodeRole } from './config-schema.ts';
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  NODE_PROTOCOL,
  parseSecondaryFrame,
  skewFor,
  type ClockSkew,
  type HelloFrame,
  type PeerModuleInfo,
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

export type NodesState = {
  role: NodeRole;
  peers: NodePeerState[];
  remoteModules: Record<string, RemoteModuleState>;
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
};

type ActiveConnection = {
  nodeId: string;
  socket: NodeSocket;
  pingTimer?: NodeJS.Timeout;
  pongTimer?: NodeJS.Timeout;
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

/** Manages paired secondary WebSocket sessions, `hello` validation, clock skew, build drift, and heartbeat liveness. */
export function createNodeHub({
  db,
  role,
  hubVersion = '1.0.0',
  buildId = 'unknown',
  log = silentLog,
}: {
  db: Db;
  role: NodeRole;
  hubVersion?: string;
  buildId?: string;
  log?: NodeHubLog;
}) {
  let currentBuildId = buildId;
  const active = new Map<string, ActiveConnection>();
  const metaByNode = new Map<string, PeerRuntimeMeta>();
  const events = new EventEmitter();

  function notify() {
    events.emit('change');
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

  function dropConnection(conn: ActiveConnection, emitChange: boolean) {
    clearTimers(conn);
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
      const previous = active.get(peer.nodeId);
      if (previous) {
        dropConnection(previous, false);
        previous.socket.close(4408, 'Replaced by newer connection');
      }

      const conn: ActiveConnection = {
        nodeId: peer.nodeId,
        socket,
        cleanup: disposeListeners,
      };
      activeConn = conn;
      active.set(peer.nodeId, conn);
      metaByNode.set(peer.nodeId, {
        lastSeenAt: now,
        hubVersion: frame.hubVersion,
        versionDrift,
        buildId: frame.buildId,
        buildDrift,
        skew,
        capabilities: [...frame.capabilities],
        modules: [...frame.modules],
      });

      try {
        db.update(peers)
          .set({ lastSeenAt: new Date(now), lastManifestJson: capManifestJson(frame) })
          .where(eq(peers.id, peer.peerId))
          .run();
      } catch (error) {
        log.error({ err: error, nodeId: peer.nodeId }, 'Failed to persist peer manifest');
      }

      startHeartbeat(conn);
      notify();
    }

    function onMessage(data: unknown, isBinary = false) {
      if (disposed) return;
      if (isBinary) {
        disposeListeners();
        socket.close(4400, 'Binary frames not supported');
        return;
      }
      const frame = parseSecondaryFrame(data);
      if (!frame) {
        disposeListeners();
        socket.close(4400, 'Invalid frame');
        return;
      }
      if (!welcomed) {
        if (frame.t !== 'hello') {
          disposeListeners();
          socket.close(4400, 'Expected hello');
          return;
        }
        acceptHello(frame);
        return;
      }
      if (frame.t === 'pong' && activeConn?.pongTimer) {
        clearTimeout(activeConn.pongTimer);
        activeConn.pongTimer = undefined;
      }
    }

    function onError(error: unknown) {
      log.warn({ err: error, nodeId: peer.nodeId }, 'Node WebSocket error');
    }

    socket.on('message', onMessage);
    socket.on('error', onError);
    socket.once('close', () => {
      if (activeConn) dropConnection(activeConn, true);
      else disposeListeners();
    });
  }

  async function state(): Promise<NodesState> {
    if (role !== 'primary') {
      return { role, peers: [], remoteModules: {} };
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

    return { role, peers: peerStates, remoteModules };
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

  function close() {
    for (const conn of active.values()) {
      clearTimers(conn);
      conn.cleanup();
      conn.socket.close(1001, 'Server closing');
    }
    active.clear();
  }

  return { attach, state, subscribe, revoke, setBuildId, close };
}

export type NodeHub = ReturnType<typeof createNodeHub>;
