import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, mock, test } from 'node:test';
import { z } from 'zod';
import { emptyConfig } from '../../core/config.ts';
import { createFakeDesktop } from '../../testing/fake-desktop.ts';
import { buildServer } from '../../server.ts';

process.env.NODE_ENV = 'test';

const LAN = '192.0.2.20';
const DAY = 86_400_000;
const dir = mkdtempSync(join(tmpdir(), 'hub-node-pair-'));
const dbPath = join(dir, 'hub.db');
let app = buildServer({ dbPath, deps: { run: createFakeDesktop() }, config: emptyConfig });
after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => mock.timers.reset());

const envelope = z.object({
  result: z.object({ data: z.unknown().optional() }).optional(),
  error: z.object({ data: z.object({ code: z.string() }) }).optional(),
});
type Options = { input?: unknown; remoteAddress?: string; token?: string };

async function call(method: 'GET' | 'POST', path: string, { input, remoteAddress, token }: Options = {}) {
  const res = await app.inject({
    method,
    url: `/trpc/${path}`,
    remoteAddress,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    payload: method === 'POST' ? JSON.stringify(input ?? {}) : undefined,
  });
  const body = envelope.parse(res.json());
  return { status: res.statusCode, data: body.result?.data, code: body.error?.data.code };
}

const codeShape = z.object({ code: z.string(), scope: z.string(), expiresAt: z.number() });
const nodeShape = z.object({ token: z.string(), nodeId: z.string(), expiresAt: z.number() });

async function createCode(scope: 'deck' | 'owner-desk' | 'node', token?: string, remoteAddress?: string) {
  return call('POST', 'pairing.createCode', { input: { scope }, token, remoteAddress });
}

async function pairDevice(scope: 'deck' | 'owner-desk') {
  const { code } = codeShape.parse((await createCode(scope)).data);
  const res = await call('POST', 'pairing.redeem', { input: { code, deviceName: 'Phone' }, remoteAddress: LAN });
  return z.object({ token: z.string() }).parse(res.data).token;
}

const redeemNode = (code: string, nodeId = 'pc-main', remoteAddress = LAN) =>
  call('POST', 'pairing.redeemNode', { input: { code, nodeId, name: 'PC' }, remoteAddress });

const devicesCount = async () => z.array(z.unknown()).parse((await call('GET', 'devices.list')).data).length;
// Test-only second handle on the server's file, read-only: the table is not exposed through tRPC in this session.
function peersDump() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return z.array(z.record(z.string(), z.unknown())).parse(db.prepare('SELECT * FROM peers').all());
  } finally {
    db.close();
  }
}

void test('A3: only the host machine creates a node code', async () => {
  const loopback = await createCode('node');
  assert.equal(loopback.status, 200);
  const created = codeShape.parse(loopback.data);
  assert.equal(created.scope, 'node');
  assert.match(created.code, /^\d{6}$/);
  const ownerDesk = await pairDevice('owner-desk');
  const deck = await pairDevice('deck');
  assert.equal((await createCode('node', ownerDesk, LAN)).code, 'FORBIDDEN');
  assert.equal((await createCode('node', deck, LAN)).code, 'FORBIDDEN');
  // An owner-desk device mints desk codes too (owner, 2026-12-14): on an always-on server the host has no screen.
  assert.equal((await createCode('owner-desk', ownerDesk, LAN)).status, 200);
  assert.equal((await createCode('owner-desk', deck, LAN)).code, 'FORBIDDEN');
  assert.equal((await createCode('deck', ownerDesk, LAN)).status, 200);
});

void test('A4: redeemNode returns a token once and stores only its hash', async () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  mock.timers.enable({ apis: ['Date'], now });
  const before = await devicesCount();
  const { code } = codeShape.parse((await createCode('node')).data);
  const res = await redeemNode(code);
  assert.equal(res.status, 200);
  const node = nodeShape.parse(res.data);
  assert.equal(node.token.length, 43);
  assert.equal(node.nodeId, 'pc-main');
  assert.equal(node.expiresAt, now + 180 * DAY);
  assert.equal(await devicesCount(), before);
  const dump = JSON.stringify(peersDump());
  assert.ok(dump.includes(createHash('sha256').update(node.token).digest('hex')));
  assert.ok(!dump.includes(node.token));
});

void test('A4: wrong node codes are BAD_REQUEST, then the shared limiter answers TOO_MANY_REQUESTS', async () => {
  codeShape.parse((await createCode('node')).data);
  const address = '192.0.2.77';
  for (let attempt = 1; attempt <= 5; attempt++)
    assert.equal((await redeemNode('000000', 'pc-main', address)).code, 'BAD_REQUEST');
  assert.equal((await redeemNode('000000', 'pc-main', address)).code, 'TOO_MANY_REQUESTS');
});

void test('A5: code kinds do not cross and a crossed attempt does not burn the code', async () => {
  const node = codeShape.parse((await createCode('node')).data);
  const crossed = await call('POST', 'pairing.redeem', {
    input: { code: node.code, deviceName: 'Phone' },
    remoteAddress: '192.0.2.31',
  });
  assert.equal(crossed.code, 'BAD_REQUEST');
  assert.equal((await redeemNode(node.code, 'pc-cross', '192.0.2.31')).status, 200);

  const before = await devicesCount();
  const deck = codeShape.parse((await createCode('deck')).data);
  assert.equal((await redeemNode(deck.code, 'pc-wrong', '192.0.2.32')).code, 'BAD_REQUEST');
  assert.equal(await devicesCount(), before);
  const redeemed = await call('POST', 'pairing.redeem', {
    input: { code: deck.code, deviceName: 'Phone' },
    remoteAddress: '192.0.2.32',
  });
  assert.equal(redeemed.status, 200);
});

void test('A6: re-pairing a node id replaces its row', async () => {
  const first = codeShape.parse((await createCode('node')).data);
  nodeShape.parse((await redeemNode(first.code, 'pc-again', '192.0.2.41')).data);
  const second = codeShape.parse((await createCode('node')).data);
  nodeShape.parse((await redeemNode(second.code, 'pc-again', '192.0.2.41')).data);
  const rows = peersDump().filter((row) => row['node_id'] === 'pc-again');
  assert.equal(rows.length, 1);
});

void test('A8: a node token is not a client token', async () => {
  const { code } = codeShape.parse((await createCode('node')).data);
  const node = nodeShape.parse((await redeemNode(code, 'pc-client', '192.0.2.51')).data);
  assert.equal((await call('GET', 'health', { token: node.token, remoteAddress: LAN })).code, 'UNAUTHORIZED');
  const deck = await pairDevice('deck');
  assert.equal((await call('GET', 'health', { token: deck, remoteAddress: LAN })).status, 200);
});

void test('A4: the node token lifetime follows server.nodeTokenTtlDays', async () => {
  await app.close();
  app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, server: { ...emptyConfig.server, nodeTokenTtlDays: 30 } },
  });
  const now = Date.parse('2026-12-07T10:00:00Z');
  mock.timers.enable({ apis: ['Date'], now });
  const { code } = codeShape.parse((await createCode('node')).data);
  assert.equal(nodeShape.parse((await redeemNode(code)).data).expiresAt, now + 30 * DAY);
});

void test('B1: first node pairing sets restarting when configured, while re-pairing does not', async (t) => {
  const pairDir = mkdtempSync(join(tmpdir(), 'hub-node-restart-'));
  t.after(() => rmSync(pairDir, { recursive: true, force: true }));
  let restarts = 0;
  const restartApp = buildServer({
    dbPath: join(pairDir, 'hub.db'),
    deps: { run: createFakeDesktop() },
    config: emptyConfig,
    settings: {
      configPath: join(pairDir, 'config.json'),
      onRestart: () => {
        restarts += 1;
      },
    },
  });
  t.after(() => restartApp.close());

  const callRestartApp = async (path: string, input: object) => {
    const res = await restartApp.inject({
      method: 'POST',
      url: `/trpc/${path}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(input),
    });
    assert.equal(res.statusCode, 200, res.body);
    return envelope.parse(res.json()).result?.data;
  };

  const redeemShape = nodeShape.extend({ restarting: z.boolean() });
  const firstCode = codeShape.parse(await callRestartApp('pairing.createCode', { scope: 'node' })).code;
  const first = redeemShape.parse(
    await callRestartApp('pairing.redeemNode', { code: firstCode, nodeId: 'pc-main', name: 'PC' }),
  );
  assert.equal(first.restarting, true);

  const secondCode = codeShape.parse(await callRestartApp('pairing.createCode', { scope: 'node' })).code;
  const second = redeemShape.parse(
    await callRestartApp('pairing.redeemNode', { code: secondCode, nodeId: 'pc-main', name: 'PC' }),
  );
  assert.equal(second.restarting, false);

  const thirdCode = codeShape.parse(await callRestartApp('pairing.createCode', { scope: 'node' })).code;
  const third = redeemShape.parse(
    await callRestartApp('pairing.redeemNode', { code: thirdCode, nodeId: 'pc-second', name: 'PC 2' }),
  );
  assert.equal(third.restarting, false);
  assert.equal(restarts, 1);
});
