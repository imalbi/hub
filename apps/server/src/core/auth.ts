import { eq } from 'drizzle-orm';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Db } from '../db/index.ts';
import { DEFAULT_DEVICE_TOKEN_TTL_DAYS } from './config-schema.ts';
import { agents, devices, peers, type DeviceScope } from '../db/schema.ts';

export type { DeviceScope };

export type Client =
  | { kind: 'loopback' }
  | { kind: 'device'; deviceId: number; expiresAt: number; scope?: Exclude<DeviceScope, 'guest'> }
  | { kind: 'guest'; deviceId: number; expiresAt: number }
  | { kind: 'agent'; agentId: number; name: string }
  | { kind: 'anonymous' };

export const isOwner = (client: Client): boolean =>
  client.kind === 'loopback' || (client.kind === 'device' && client.scope === 'owner-desk');

/** Read per call, never cached on a connection: the owner can switch it from the same desk that holds the socket. */
export async function hasPcAccess(db: Db, client: Client): Promise<boolean> {
  if (client.kind !== 'device' || client.scope !== 'owner-desk') return false;
  const [row] = await db.select({ pcAccess: devices.pcAccess }).from(devices).where(eq(devices.id, client.deviceId));
  return row?.pcAccess ?? false;
}

/** Same rule for an MCP agent (the `Locale` pseudo-agent has id 0 and no row): read per call, never cached. */
export async function hasAgentPcAccess(db: Db, client: Client): Promise<boolean> {
  if (client.kind !== 'agent' || client.agentId === 0) return false;
  const [row] = await db.select({ pcAccess: agents.pcAccess }).from(agents).where(eq(agents.id, client.agentId));
  return row?.pcAccess ?? false;
}

export const isDeckDevice = (client: Client): boolean =>
  client.kind === 'device' && (client.scope ?? 'deck') === 'deck';

/** What decides who is calling. A Fastify request and the raw WebSocket upgrade request both have this shape. */
export type Peer = { socket: { remoteAddress?: string | undefined }; headers: IncomingHttpHeaders };
export type IsLoopback = (peer: Peer) => boolean;

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** The TCP peer address only. `X-Forwarded-For` is never read: any LAN client can send it. */
export const isLoopbackPeer: IsLoopback = ({ socket }) => LOOPBACK_ADDRESSES.has(socket.remoteAddress ?? '');

export const newToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
/** A guest's hash can never equal a device's, so whoever looks for a device, an older Hub included, does not find a guest. */
export const hashGuestToken = (token: string) => hashToken(`guest:${token}`);

/** Accepts the per-boot host secret only when the TCP peer itself is loopback. */
export function isHostTokenPeer(peer: Peer, token: string | null, hostToken?: string): boolean {
  if (!hostToken || !token || !isLoopbackPeer(peer)) return false;
  const candidate = Buffer.from(token, 'utf8');
  const expected = Buffer.from(hostToken, 'utf8');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export async function resolveAgent(db: Db, token: string | null): Promise<Client> {
  if (!token) return { kind: 'anonymous' };
  const [agent] = await db
    .select()
    .from(agents)
    .where(eq(agents.tokenHash, hashToken(token)))
    .limit(1);
  return agent ? { kind: 'agent', agentId: agent.id, name: agent.name } : { kind: 'anonymous' };
}

/** A secondary node's own token: only its `peers` row answers it, so a node token is never a device token. */
export async function resolveNode(
  db: Db,
  token: string | null,
): Promise<{ peerId: number; nodeId: string; expiresAt: number } | null> {
  if (!token) return null;
  const [peer] = await db
    .select()
    .from(peers)
    .where(eq(peers.tokenHash, hashToken(token)))
    .limit(1);
  if (!peer) return null;
  const now = Date.now();
  if (now >= peer.expiresAt.getTime()) return null;
  return { peerId: peer.id, nodeId: peer.nodeId, expiresAt: peer.expiresAt.getTime() };
}

/** `Authorization: Bearer <token>` over HTTP; a WebSocket cannot set headers from a browser, so it sends `token` in its connection params. */
export function extractToken(
  authorization: string | undefined,
  connectionParams: Record<string, string | undefined> | null,
) {
  return /^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? connectionParams?.['token'] ?? null;
}

const SEEN_EVERY_MS = 60_000;

export const deviceTokenExpiresAt = (createdAt: Date, ttlDays: number) => createdAt.getTime() + ttlDays * 86_400_000;

export async function resolveClient(
  db: Db,
  isLoopback: IsLoopback,
  peer: Peer,
  token: string | null,
  ttlDays = DEFAULT_DEVICE_TOKEN_TTL_DAYS,
  hostToken?: string,
): Promise<Client> {
  if (isLoopback(peer) || isHostTokenPeer(peer, token, hostToken)) return { kind: 'loopback' };
  if (!token) return { kind: 'anonymous' };
  const [device] = await db
    .select()
    .from(devices)
    .where(eq(devices.tokenHash, hashToken(token)))
    .limit(1);
  if (!device || device.scope === 'guest') return { kind: 'anonymous' };
  const now = Date.now();
  const expiresAt = deviceTokenExpiresAt(device.createdAt, ttlDays);
  if (now >= expiresAt) return { kind: 'anonymous' };
  await touchDevice(db, peer, device, now);
  const scope = device.scope === 'owner-desk' ? 'owner-desk' : 'deck';
  return { kind: 'device', deviceId: device.id, expiresAt, scope };
}

/**
 * A paired guest, or null. Only the tRPC context asks: `/files`, `/m/*`, `/mcp` and `/node/ws` use `resolveClient`,
 * where a guest is anonymous, so a new door does not open to a guest by forgetting a check.
 */
export async function resolveGuest(
  db: Db,
  peer: Peer,
  token: string | null,
  ttlDays = DEFAULT_DEVICE_TOKEN_TTL_DAYS,
): Promise<Extract<Client, { kind: 'guest' }> | null> {
  if (!token) return null;
  const [device] = await db
    .select()
    .from(devices)
    .where(eq(devices.tokenHash, hashGuestToken(token)))
    .limit(1);
  if (device?.scope !== 'guest') return null;
  const now = Date.now();
  const expiresAt = deviceTokenExpiresAt(device.createdAt, ttlDays);
  if (now >= expiresAt) return null;
  await touchDevice(db, peer, device, now);
  return { kind: 'guest', deviceId: device.id, expiresAt };
}

async function touchDevice(db: Db, peer: Peer, device: typeof devices.$inferSelect, now: number) {
  const lastSeenIp = peer.socket.remoteAddress ?? null;
  // Not on every request: the deck polls nothing, but a socket and its calls would otherwise write all day.
  const refreshSeen = now - device.lastSeenAt.getTime() >= SEEN_EVERY_MS;
  if (refreshSeen || device.lastSeenIp !== lastSeenIp)
    await db
      .update(devices)
      .set({ lastSeenIp, ...(refreshSeen && { lastSeenAt: new Date(now) }) })
      .where(eq(devices.id, device.id));
}

type Closable = { close(code?: number, reason?: string): void; once(event: 'close', listener: () => void): unknown };

/** For a tRPC WebSocket, the adapter hands the socket over where the typings say `FastifyReply`. */
export const isSocket = (value: unknown): value is Closable =>
  typeof value === 'object' &&
  value !== null &&
  'close' in value &&
  typeof value.close === 'function' &&
  'once' in value &&
  typeof value.once === 'function';

/** The open sockets of each paired device, so revoking one can close them: a socket is authenticated once, when it connects. */
export function createDeviceSockets() {
  const open = new Map<number, Set<Closable>>();

  function track(deviceId: number, socket: Closable, expiresAt: number) {
    let expiry: NodeJS.Timeout | undefined;
    function expire() {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) socket.close(4401, 'Device token expired');
      // Node clamps longer delays to 1 ms; recheck at its maximum delay instead.
      else expiry = setTimeout(expire, Math.min(remaining, 2_147_483_647)).unref();
    }
    const sockets = open.get(deviceId) ?? new Set<Closable>();
    open.set(deviceId, sockets);
    sockets.add(socket);
    socket.once('close', () => {
      clearTimeout(expiry);
      sockets.delete(socket);
      if (sockets.size === 0) open.delete(deviceId);
    });
    expire();
  }

  function closeAll(deviceId: number) {
    for (const socket of open.get(deviceId) ?? []) socket.close(4401, 'Device revoked');
  }

  return { track, closeAll };
}

export type DeviceSockets = ReturnType<typeof createDeviceSockets>;

/**
 * The open sockets of each paired node. A node token has its own expiry, so revoking a node closes its sockets with
 * 4401; there is no expiry timer here, the peer row decides when a token stops answering.
 */
export function createNodeSockets() {
  const open = new Map<number, Set<Closable>>();

  function track(peerId: number, socket: Closable) {
    const sockets = open.get(peerId) ?? new Set<Closable>();
    open.set(peerId, sockets);
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
      if (sockets.size === 0) open.delete(peerId);
    });
  }

  function closeAll(peerId: number) {
    for (const socket of open.get(peerId) ?? []) socket.close(4401, 'Node revoked');
  }

  return { track, closeAll };
}

export type NodeSockets = ReturnType<typeof createNodeSockets>;
