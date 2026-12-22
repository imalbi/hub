import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, before, mock, test } from 'node:test';
import { z } from 'zod';
import { emptyConfig } from './config.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { buildServer } from '../server.ts';
import { startNodePairFixture } from '../testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';

const LAN = '192.0.2.20';
const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() }, config: emptyConfig });
let port = 0;
before(async () => {
  port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
});
after(() => app.close());
afterEach(() => mock.timers.reset());

const envelope = z.object({ result: z.object({ data: z.unknown() }) });

async function post(path: string, input: unknown, remoteAddress?: string) {
  const res = await app.inject({
    method: 'POST',
    url: `/trpc/${path}`,
    remoteAddress,
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(input),
  });
  return envelope.parse(res.json()).result.data;
}

const code = async (scope: 'deck' | 'node') =>
  z.object({ code: z.string() }).parse(await post('pairing.createCode', { scope })).code;

async function nodeToken(nodeId = 'pc-main') {
  const data = await post('pairing.redeemNode', { code: await code('node'), nodeId, name: 'PC' }, LAN);
  return z.object({ token: z.string() }).parse(data).token;
}

async function deviceToken() {
  const data = await post('pairing.redeem', { code: await code('deck'), deviceName: 'Phone' }, LAN);
  return z.object({ token: z.string() }).parse(data).token;
}

async function agentToken() {
  return z.object({ token: z.string() }).parse(await post('agents.create', { name: 'Agent' })).token;
}

/** A raw upgrade to /node/ws; resolves with the HTTP status, 101 when accepted. */
function upgrade({ token, origin, host }: { token?: string; origin?: string; host?: string } = {}) {
  return new Promise<number>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: '/node/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        ...(host && { Host: host }),
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(origin && { Origin: origin }),
      },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

void test('A7: /node/ws upgrade matrix', async () => {
  const node = await nodeToken();
  assert.equal(await upgrade({ token: node }), 101);
  assert.equal(await upgrade({ token: node, origin: 'http://127.0.0.1:5173' }), 403);
  assert.equal(await upgrade({ token: node, origin: 'https://evil.example' }), 403);
  assert.equal(await upgrade(), 401);
  assert.equal(await upgrade({ token: 'not-a-token' }), 401);
  assert.equal(await upgrade({ token: await deviceToken() }), 401);
  assert.equal(await upgrade({ token: await agentToken() }), 401);
  assert.equal(await upgrade({ token: node, host: 'evil.example' }), 421);
});

void test('A7: a node token past its expiry is refused', async () => {
  const node = await nodeToken('pc-expiring');
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 181 * 86_400_000 });
  assert.equal(await upgrade({ token: node }), 401);
});

void test('A7: the token is never read from the query string', async () => {
  const node = await nodeToken('pc-query');
  const status = await new Promise<number>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: `/node/ws?token=${node}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 401);
});

void test('A6: re-pairing a node closes the old socket with 4401 and refuses the old token', async () => {
  const old = await nodeToken('pc-repair');
  const ws = new WebSocket(`ws://127.0.0.1:${port}/node/ws`, { headers: { Authorization: `Bearer ${old}` } });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('socket error before open')));
  });
  const closed = new Promise<number>((resolve) => ws.addEventListener('close', (event) => resolve(event.code)));
  const fresh = await nodeToken('pc-repair');
  assert.equal(await closed, 4401);
  assert.equal(await upgrade({ token: old }), 401);
  assert.equal(await upgrade({ token: fresh }), 101);
});

void test('A7: the trpc WebSocket keeps refusing a missing Origin', async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: '/trpc',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
});

void test('a node whose token ends within two weeks leaves one Inbox notice, a fresh one none', async (t) => {
  for (const [days, notices] of [
    [10, 1],
    [100, 0],
  ] as const) {
    const fx = await startNodePairFixture(t);
    await fx.stopSecondary();
    await fx.waitForPeerOnline(false);
    const db = new DatabaseSync(fx.primaryDb);
    db.prepare('UPDATE peers SET expires_at = ?').run(Date.now() + days * 86_400_000);
    db.close();
    for (let i = 0; i < 2; i++) {
      await fx.startSecondary();
      await fx.waitForPeerOnline(true);
      await fx.stopSecondary();
      await fx.waitForPeerOnline(false);
    }
    const state = await fx.primaryCall('GET', 'inbox.state');
    const items = z.object({ items: z.array(z.object({ writer: z.string(), title: z.string(), link: z.string() })) });
    const found = items.parse(state.data).items.filter((item) => item.writer === 'devices');
    assert.equal(found.length, notices, `${days} days`);
    if (notices) assert.match(found[0]?.title ?? '', /^Il collegamento con PC scade il /);
  }
});
