import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { afterEach, mock, test } from 'node:test';
import { openDb } from '../db/index.ts';
import { peers } from '../db/schema.ts';
import { createNodeHub, type NodeSocket } from './node-hub.ts';

class FakeNodeSocket extends EventEmitter implements NodeSocket {
  readyState = 1;
  readonly sent: string[] = [];
  readonly closedWith: Array<{ code?: number; reason?: string }> = [];
  terminated = false;

  send(data: string) {
    if (this.readyState !== 1) return;
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    if (this.readyState === 3) return;
    this.closedWith.push({ code, reason });
    this.readyState = 3;
    this.emit('close', code ?? 1000, Buffer.from(reason ?? ''));
  }

  terminate() {
    if (this.readyState === 3) return;
    this.terminated = true;
    this.readyState = 3;
    this.emit('close', 1006, Buffer.alloc(0));
  }

  receive(frame: unknown) {
    const raw = typeof frame === 'string' ? frame : JSON.stringify(frame);
    this.emit('message', Buffer.from(raw, 'utf8'));
  }
}

const silentLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function setupDb(t: test.TestContext, nodeIds: readonly string[] = ['pc-main']) {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const createdAt = new Date(1_700_000_000_000);
  const expiresAt = new Date(1_700_000_000_000 + 86_400_000);
  for (let i = 0; i < nodeIds.length; i++) {
    const nodeId = nodeIds[i];
    db.insert(peers)
      .values({
        nodeId,
        name: `PC ${nodeId}`,
        role: 'secondary',
        tokenHash: `hash-${i}-${nodeId}`,
        createdAt,
        expiresAt,
        lastSeenAt: createdAt,
      })
      .run();
  }
  const rows = db.select().from(peers).all();
  return { db, rows };
}

function validHello(overrides: Record<string, unknown> = {}) {
  return {
    t: 'hello',
    nodeId: 'pc-main',
    protocol: 1,
    hubVersion: '1.0.0',
    buildId: 'abc123456789',
    nowMs: Date.now(),
    role: 'secondary',
    capabilities: ['desktop'],
    modules: [{ name: 'audio', status: 'on' }],
    ...overrides,
  };
}

afterEach(() => {
  mock.timers.reset();
});

void test('A9: hello rejects invalid JSON and invalid frame shape with 4400', async (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const badJson = new FakeNodeSocket();
  hub.attach(peer, badJson);
  badJson.receive('{not-json');
  assert.equal(badJson.closedWith[0]?.code, 4400);

  const badShape = new FakeNodeSocket();
  hub.attach(peer, badShape);
  badShape.receive({ t: 'hello', nodeId: 'pc-main' });
  assert.equal(badShape.closedWith[0]?.code, 4400);

  const snapshot = await hub.state();
  assert.equal(snapshot.peers[0]?.online, false);
});

void test('A9: non-hello frame sent before hello closes 4400 and is not routed', (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const socket = new FakeNodeSocket();
  hub.attach(peer, socket);
  socket.receive({ t: 'res', reqId: 'req-1', ok: true, data: { ok: true } });
  assert.equal(socket.closedWith[0]?.code, 4400);
});

void test('A9: protocol mismatch or hubVersion major mismatch closes 4409; minor bump sets versionDrift', async (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const badProto = new FakeNodeSocket();
  hub.attach(peer, badProto);
  badProto.receive(validHello({ protocol: 2 }));
  assert.equal(badProto.closedWith[0]?.code, 4409);

  const badMajor = new FakeNodeSocket();
  hub.attach(peer, badMajor);
  badMajor.receive(validHello({ hubVersion: '2.0.0' }));
  assert.equal(badMajor.closedWith[0]?.code, 4409);

  const minorDrift = new FakeNodeSocket();
  hub.attach(peer, minorDrift);
  minorDrift.receive(validHello({ hubVersion: '1.1.0' }));
  assert.equal(minorDrift.closedWith.length, 0);
  assert.equal(minorDrift.readyState, 1);

  const snapshot = await hub.state();
  assert.equal(snapshot.peers[0]?.online, true);
  assert.equal(snapshot.peers[0]?.hubVersion, '1.1.0');
  assert.equal(snapshot.peers[0]?.versionDrift, true);
});

void test('A9: second connection for the same nodeId closes the first socket with 4408', async (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const first = new FakeNodeSocket();
  hub.attach(peer, first);
  first.receive(validHello());
  assert.equal(first.readyState, 1);

  const second = new FakeNodeSocket();
  hub.attach(peer, second);
  second.receive(validHello());

  assert.equal(first.closedWith[0]?.code, 4408);
  assert.equal(first.readyState, 3);
  assert.equal(second.readyState, 1);

  const snapshot = await hub.state();
  assert.equal(snapshot.peers[0]?.online, true);
});

void test('A9b: buildDrift matches buildId and flags mismatch or unknown without closing socket', async (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const s1 = new FakeNodeSocket();
  hub.attach(peer, s1);
  s1.receive(validHello({ buildId: 'abc' }));
  assert.equal((await hub.state()).peers[0]?.buildDrift, false);
  assert.equal(s1.readyState, 1);

  const s2 = new FakeNodeSocket();
  hub.attach(peer, s2);
  s2.receive(validHello({ buildId: 'def' }));
  assert.equal((await hub.state()).peers[0]?.buildDrift, true);
  assert.equal(s2.readyState, 1);

  const s3 = new FakeNodeSocket();
  hub.attach(peer, s3);
  s3.receive(validHello({ buildId: 'unknown' }));
  assert.equal((await hub.state()).peers[0]?.buildDrift, true);
  assert.equal(s3.readyState, 1);
  assert.equal(s3.closedWith.length, 0);
});

void test('A10: clock skew from hello.nowMs classifies ok, warn, and refuse using absolute delta', async (t) => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_700_000_000_000 });
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const cases: ReadonlyArray<{ deltaMs: number; expected: 'ok' | 'warn' | 'refuse' }> = [
    { deltaMs: 1_000, expected: 'ok' },
    { deltaMs: 6_000, expected: 'warn' },
    { deltaMs: -6_000, expected: 'warn' },
    { deltaMs: 31_000, expected: 'refuse' },
  ];

  for (const item of cases) {
    const socket = new FakeNodeSocket();
    hub.attach(peer, socket);
    socket.receive(validHello({ nowMs: Date.now() + item.deltaMs }));
    assert.equal(socket.readyState, 1);
    const snapshot = await hub.state();
    assert.equal(snapshot.peers[0]?.skew, item.expected);
  }
});

void test('A11: heartbeat sends ping at 10000ms, pong at 10001ms keeps online, timeout at 13000ms sets offline and closes socket', async (t) => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_700_000_000_000 });
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const liveSocket = new FakeNodeSocket();
  hub.attach(peer, liveSocket);
  liveSocket.receive(validHello({ nowMs: Date.now() }));
  assert.equal((await hub.state()).peers[0]?.online, true);

  mock.timers.tick(9_999);
  assert.equal(liveSocket.sent.length, 0);

  mock.timers.tick(1);
  assert.deepEqual(
    liveSocket.sent.map((raw) => JSON.parse(raw)),
    [{ t: 'ping' }],
  );

  mock.timers.tick(1);
  liveSocket.receive({ t: 'pong' });
  mock.timers.tick(3_000);
  assert.equal((await hub.state()).peers[0]?.online, true);
  assert.equal(liveSocket.readyState, 1);

  // Advance to the next ping at 20_000 ms (7_000 ms later), then let pong time out at 23_000 ms.
  mock.timers.tick(6_999);
  assert.equal(liveSocket.sent.length, 2);

  mock.timers.tick(2_999);
  assert.equal((await hub.state()).peers[0]?.online, true);
  assert.equal(liveSocket.readyState, 1);

  mock.timers.tick(1);
  assert.equal((await hub.state()).peers[0]?.online, false);
  assert.equal(liveSocket.readyState, 3);
});
