import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { z } from 'zod';
import { emptyConfig, type Config } from './config.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { NODE_PROTOCOL } from './node-protocol.ts';

process.env.NODE_ENV = 'test';

const LAN = '192.0.2.20';

const primaryConfig: Config = {
  ...emptyConfig,
  server: { ...emptyConfig.server, role: 'primary' },
};

const envelope = z.object({ result: z.object({ data: z.unknown() }) });
const errorEnvelope = z.object({ error: z.object({ message: z.string(), data: z.object({ code: z.string() }) }) });

async function post(
  app: ReturnType<typeof buildServer>,
  path: string,
  input: unknown,
  opts: { remoteAddress?: string; token?: string } = {},
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await app.inject({
    method: 'POST',
    url: `/trpc/${path}`,
    remoteAddress: opts.remoteAddress,
    headers,
    payload: JSON.stringify(input),
  });
  return res;
}

async function getQuery(app: ReturnType<typeof buildServer>, path: string, remoteAddress?: string) {
  const res = await app.inject({
    method: 'GET',
    url: `/trpc/${path}`,
    remoteAddress,
  });
  return envelope.parse(res.json()).result.data;
}

async function mintTokens(app: ReturnType<typeof buildServer>, nodeId = 'pc-main') {
  const nodeCodeRes = await post(app, 'pairing.createCode', { scope: 'node' });
  const nodeCode = z.object({ code: z.string() }).parse(envelope.parse(nodeCodeRes.json()).result.data).code;
  const redeemedNode = await post(
    app,
    'pairing.redeemNode',
    { code: nodeCode, nodeId, name: 'PC Main' },
    { remoteAddress: LAN },
  );
  const { token: nodeToken, expiresAt } = z
    .object({ token: z.string(), expiresAt: z.number() })
    .parse(envelope.parse(redeemedNode.json()).result.data);

  const deckCodeRes = await post(app, 'pairing.createCode', { scope: 'deck' });
  const deckCode = z.object({ code: z.string() }).parse(envelope.parse(deckCodeRes.json()).result.data).code;
  const redeemedDeck = await post(
    app,
    'pairing.redeem',
    { code: deckCode, deviceName: 'Phone' },
    { remoteAddress: LAN },
  );
  const { token: deckToken } = z.object({ token: z.string() }).parse(envelope.parse(redeemedDeck.json()).result.data);

  return { nodeToken, deckToken, expiresAt };
}

function connectNodeWs(port: number, token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/node/ws`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('node ws failed to open')), { once: true });
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }), { once: true });
  });
  return { ws, opened, closed };
}

function connectTrpcSub(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
    headers: { Origin: 'http://127.0.0.1:5173' },
  });
  const queue: unknown[] = [];
  const waiting: Array<(message: unknown) => void> = [];
  ws.addEventListener('message', (event) => {
    const message: unknown = JSON.parse(String(event.data));
    const waiter = waiting.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('trpc ws failed to open')), { once: true });
  });

  function next(ms = 1000) {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise<unknown>((resolve, reject) => {
      const onMessage = (message: unknown) => {
        clearTimeout(timer);
        resolve(message);
      };
      const timer = setTimeout(() => {
        const index = waiting.indexOf(onMessage);
        if (index !== -1) waiting.splice(index, 1);
        reject(new Error(`no message within ${ms}ms`));
      }, ms);
      waiting.push(onMessage);
    });
  }

  async function subscribe(path: string) {
    await opened;
    ws.send(JSON.stringify({ id: 1, method: 'subscription', params: { path } }));
  }

  return {
    ws,
    subscribe,
    next,
    expectNoMessage: (ms = 80) =>
      next(ms).then(
        () => true,
        () => false,
      ),
  };
}

function rawUpgradeStatus(port: number, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      port,
      path: '/node/ws',
      headers: {
        Host: `127.0.0.1:${port}`,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        Authorization: `Bearer ${token}`,
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('error', reject);
    req.end();
  });
}

function helloFrame(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    t: 'hello',
    nodeId: 'pc-main',
    protocol: NODE_PROTOCOL,
    hubVersion: '1.0.0',
    buildId: 'abc123456789',
    nowMs: Date.now(),
    role: 'secondary',
    capabilities: ['desktop'],
    modules: [
      { name: 'audio', status: 'on' },
      { name: 'media', status: 'on' },
    ],
    ...overrides,
  });
}

void test('A12: nodes.state returns standalone empty shape when standalone', async (t) => {
  const standalone = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), buildId: 'abc123456789' },
    config: emptyConfig,
  });
  t.after(() => standalone.close());
  await standalone.ready();

  const state = await getQuery(standalone, 'nodes.state');
  assert.deepEqual(state, { role: 'standalone', peers: [], remoteModules: {} });
});

void test('A12: nodes.state on primary lists connected peer metadata; deck token on nodes.revoke is FORBIDDEN', async (t) => {
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), buildId: 'abc123456789' },
    config: primaryConfig,
  });
  const port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  t.after(() => app.close());

  const { nodeToken, deckToken, expiresAt } = await mintTokens(app);
  const { ws, opened } = connectNodeWs(port, nodeToken);
  t.after(() => ws.close());
  await opened;
  ws.send(helloFrame());

  // Allow the server frame handler to record the hello snapshot.
  await new Promise((r) => setTimeout(r, 30));

  const state = z
    .object({
      role: z.literal('primary'),
      peers: z.array(
        z.object({
          nodeId: z.string(),
          name: z.string(),
          online: z.boolean(),
          lastSeenAt: z.number(),
          expiresAt: z.number(),
          hubVersion: z.string(),
          versionDrift: z.boolean(),
          buildId: z.string(),
          buildDrift: z.boolean(),
          skew: z.enum(['ok', 'warn', 'refuse']),
          capabilities: z.array(z.string()),
          modules: z.array(z.object({ name: z.string(), status: z.string() })),
        }),
      ),
      remoteModules: z.record(z.string(), z.object({ online: z.boolean(), nodeId: z.string() })),
    })
    .parse(await getQuery(app, 'nodes.state'));

  assert.equal(state.peers.length, 1);
  const peer = state.peers[0];
  assert.equal(peer.nodeId, 'pc-main');
  assert.equal(peer.name, 'PC Main');
  assert.equal(peer.online, true);
  assert.equal(peer.expiresAt, expiresAt);
  assert.equal(peer.hubVersion, '1.0.0');
  assert.equal(peer.versionDrift, false);
  assert.equal(peer.buildId, 'abc123456789');
  assert.equal(peer.buildDrift, false);
  assert.equal(peer.skew, 'ok');
  assert.deepEqual(peer.capabilities, ['desktop']);
  assert.deepEqual(peer.modules, [
    { name: 'audio', status: 'on' },
    { name: 'media', status: 'on' },
  ]);
  assert.equal(state.remoteModules.audio?.online, true);

  const deckRes = await post(
    app,
    'nodes.revoke',
    { nodeId: 'pc-main', confirmed: true },
    { remoteAddress: LAN, token: deckToken },
  );
  assert.equal(deckRes.statusCode, 403);
  assert.equal(errorEnvelope.parse(deckRes.json()).error.data.code, 'FORBIDDEN');
});

void test('A13: nodes.revoke requires confirmed, deletes peer row, closes live socket 4401, and denies reconnect', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-nodes-revoke-'));
  const dbPath = join(dir, 'hub.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = buildServer({
    dbPath,
    deps: { run: createFakeDesktop(), buildId: 'abc123456789' },
    config: primaryConfig,
  });
  const port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  t.after(() => app.close());

  const { nodeToken } = await mintTokens(app);
  const { ws, opened, closed } = connectNodeWs(port, nodeToken);
  await opened;
  ws.send(helloFrame());
  await new Promise((r) => setTimeout(r, 30));

  const missingConfirm = await post(app, 'nodes.revoke', { nodeId: 'pc-main' });
  assert.equal(missingConfirm.statusCode, 412);
  assert.equal(errorEnvelope.parse(missingConfirm.json()).error.data.code, 'PRECONDITION_FAILED');

  const unconfirmed = await post(app, 'nodes.revoke', { nodeId: 'pc-main', confirmed: false });
  assert.equal(unconfirmed.statusCode, 412);

  // Confirm peer row stays until confirmed revoke.
  const sqliteBefore = new DatabaseSync(dbPath);
  t.after(() => sqliteBefore.close());
  assert.equal(sqliteBefore.prepare('SELECT node_id FROM peers').all().length, 1);

  const revoked = await post(app, 'nodes.revoke', { nodeId: 'pc-main', confirmed: true });
  assert.equal(revoked.statusCode, 200);

  const closeEvent = await closed;
  assert.equal(closeEvent.code, 4401);
  assert.equal(await rawUpgradeStatus(port, nodeToken), 401);

  const afterState = z.object({ peers: z.array(z.unknown()) }).parse(await getQuery(app, 'nodes.state'));
  assert.equal(afterState.peers.length, 0);
  assert.equal(sqliteBefore.prepare('SELECT node_id FROM peers').all().length, 0);
});

void test('A14: nodes.onState pushes online true, false, true in order and ignores heartbeat pong', async (t) => {
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), buildId: 'abc123456789' },
    config: primaryConfig,
  });
  const port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  t.after(() => app.close());

  const { nodeToken } = await mintTokens(app);
  const sub = connectTrpcSub(port);
  t.after(() => sub.ws.close());
  await sub.subscribe('nodes.onState');
  assert.deepEqual(await sub.next(), { id: 1, result: { type: 'started' } });

  const initialMsg = z
    .object({
      id: z.literal(1),
      result: z.object({
        type: z.literal('data'),
        data: z.object({ peers: z.array(z.object({ online: z.boolean() })) }),
      }),
    })
    .parse(await sub.next());
  assert.equal(initialMsg.result.data.peers[0]?.online, false);

  const firstConn = connectNodeWs(port, nodeToken);
  await firstConn.opened;
  firstConn.ws.send(helloFrame());

  const connectedMsg = z
    .object({
      id: z.literal(1),
      result: z.object({
        type: z.literal('data'),
        data: z.object({ peers: z.array(z.object({ online: z.boolean() })) }),
      }),
    })
    .parse(await sub.next());
  assert.equal(connectedMsg.result.data.peers[0]?.online, true);

  // Sending a pong alone must not emit any update.
  firstConn.ws.send(JSON.stringify({ t: 'pong' }));
  assert.equal(await sub.expectNoMessage(80), false);

  firstConn.ws.close();
  const disconnectedMsg = z
    .object({
      id: z.literal(1),
      result: z.object({
        type: z.literal('data'),
        data: z.object({ peers: z.array(z.object({ online: z.boolean() })) }),
      }),
    })
    .parse(await sub.next());
  assert.equal(disconnectedMsg.result.data.peers[0]?.online, false);

  const secondConn = connectNodeWs(port, nodeToken);
  t.after(() => secondConn.ws.close());
  await secondConn.opened;
  secondConn.ws.send(helloFrame());

  const reconnectedMsg = z
    .object({
      id: z.literal(1),
      result: z.object({
        type: z.literal('data'),
        data: z.object({ peers: z.array(z.object({ online: z.boolean() })) }),
      }),
    })
    .parse(await sub.next());
  assert.equal(reconnectedMsg.result.data.peers[0]?.online, true);
});
