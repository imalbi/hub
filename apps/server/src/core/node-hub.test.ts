import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, mock, test } from 'node:test';
import { TRPCError } from '@trpc/server';
import { openDb } from '../db/index.ts';
import { peers } from '../db/schema.ts';
import type { ThemeValues } from './theme-values.ts';
import { createNodeHub, resolveCaelestiaSchemePath, type NodeSocket } from './node-hub.ts';
import { NODE_PROTOCOL, primaryFrameSchema } from './node-protocol.ts';
import { protectedProcedure, router } from './trpc.ts';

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
    protocol: NODE_PROTOCOL,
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
  badProto.receive(validHello({ protocol: NODE_PROTOCOL + 1 }));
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

void test('B12: unknown t and oversized frame (>1 MiB) close 4400; unknown reqId and subId are ignored while server keeps serving without unhandled rejection', async (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const s1 = new FakeNodeSocket();
  hub.attach(peer, s1);
  s1.receive(validHello());
  assert.equal(s1.readyState, 1);

  const pendingReq = hub.request({
    moduleName: 'audio',
    path: 'audio.state',
    kind: 'query',
    input: undefined,
    caller: { kind: 'owner' },
    timeoutMs: 4_000,
  });
  const reqId = JSON.parse(s1.sent[0] ?? '{}').reqId;
  assert.equal(typeof reqId, 'string');

  // Unknown reqId, sub-data subId, and sub-end subId are ignored and leave socket open.
  s1.receive({ t: 'res', reqId: 'unknown-req-id', ok: true, data: { ignored: true } });
  s1.receive({ t: 'sub-data', subId: 'unknown-sub-id', data: { ignored: true } });
  s1.receive({ t: 'sub-end', subId: 'unknown-sub-id', code: 'INTERNAL_SERVER_ERROR', message: 'ignored' });
  assert.equal(s1.readyState, 1);

  s1.receive({ t: 'res', reqId, ok: true, data: { ok: true } });
  assert.deepEqual(await pendingReq, { ok: true });

  // Unknown frame discriminant closes 4400.
  s1.receive({ t: 'unknown-frame-type' });
  assert.equal(s1.closedWith[0]?.code, 4400);
  assert.equal(s1.readyState, 3);

  // Oversized frame (>1 MiB) with otherwise valid schema closes 4400.
  const s2 = new FakeNodeSocket();
  hub.attach(peer, s2);
  s2.receive(validHello());
  assert.equal(s2.readyState, 1);
  s2.receive(JSON.stringify({ t: 'sub-data', subId: 'unknown-sub', data: 'x'.repeat(1024 * 1024 + 1) }));
  assert.equal(s2.closedWith[0]?.code, 4400);
  assert.equal(s2.readyState, 3);

  // Hub keeps serving on subsequent connections.
  const s3 = new FakeNodeSocket();
  hub.attach(peer, s3);
  s3.receive(validHello());
  assert.equal(s3.readyState, 1);
  const nextReq = hub.request({
    moduleName: 'audio',
    path: 'audio.state',
    kind: 'query',
    input: undefined,
    caller: { kind: 'owner' },
    timeoutMs: 4_000,
  });
  const nextReqId = JSON.parse(s3.sent[0] ?? '{}').reqId;
  s3.receive({ t: 'res', reqId: nextReqId, ok: true, data: { alive: true } });
  assert.deepEqual(await nextReq, { alive: true });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(unhandled.length, 0);
});

void test('lastSeenAt is the connect time while online and the disconnect time once offline, also after a restart', async (t) => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_700_000_000_000 });
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const socket = new FakeNodeSocket();
  hub.attach(peer, socket);
  socket.receive(validHello({ nowMs: Date.now() }));
  const connectedAt = Date.now();
  mock.timers.tick(5_000);
  assert.equal((await hub.state()).peers[0]?.lastSeenAt, connectedAt);

  socket.close(1000, 'PC suspended');
  const offline = (await hub.state()).peers[0];
  assert.equal(offline?.online, false);
  assert.equal(offline?.lastSeenAt, connectedAt + 5_000);

  const restarted = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => restarted.close());
  assert.equal((await restarted.state()).peers[0]?.lastSeenAt, connectedAt + 5_000);
});

void test('R1: hello with protocol 1 is refused with 4409 and invalid caelestia closes 4400', (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const proto1 = new FakeNodeSocket();
  hub.attach(peer, proto1);
  proto1.receive(validHello({ protocol: 1 }));
  assert.equal(proto1.closedWith[0]?.code, 4409);

  const badCaelestia = new FakeNodeSocket();
  hub.attach(peer, badCaelestia);
  badCaelestia.receive(validHello({ protocol: NODE_PROTOCOL }));
  assert.equal(badCaelestia.readyState, 1);
  badCaelestia.receive({ t: 'caelestia', scheme: { mode: 'dark', colors: { background: 'bad' } } });
  assert.equal(badCaelestia.closedWith[0]?.code, 4400);
});

void test('R2: notifyDesktop returns false with no online desktop peer and sends to online desktop peer', (t) => {
  const { db, rows } = setupDb(t, ['pc-nodup', 'pc-desk']);
  const logs: Array<{ level: string; msg: string }> = [];
  const spyLog = {
    info: (...args: unknown[]) => logs.push({ level: 'info', msg: String(args.at(-1)) }),
    warn: (...args: unknown[]) => logs.push({ level: 'warn', msg: String(args.at(-1)) }),
    error: (...args: unknown[]) => logs.push({ level: 'error', msg: String(args.at(-1)) }),
  };
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: spyLog });
  t.after(() => hub.close());

  assert.equal(hub.notifyDesktop({ title: 'Pausa', body: 'Fatto', sound: true }), false);

  const noCapSocket = new FakeNodeSocket();
  hub.attach({ peerId: rows[0].id, nodeId: 'pc-nodup', expiresAt: rows[0].expiresAt.getTime() }, noCapSocket);
  noCapSocket.receive(validHello({ nodeId: 'pc-nodup', capabilities: [] }));
  assert.equal(hub.notifyDesktop({ title: 'Pausa', body: 'Fatto', sound: true }), false);
  assert.equal(noCapSocket.sent.length, 0);

  const logsBeforeOnline = logs.length;
  const deskSocket = new FakeNodeSocket();
  hub.attach({ peerId: rows[1].id, nodeId: 'pc-desk', expiresAt: rows[1].expiresAt.getTime() }, deskSocket);
  deskSocket.receive(validHello({ nodeId: 'pc-desk', capabilities: ['desktop'] }));
  assert.equal(hub.notifyDesktop({ title: 'Pausa', body: 'Fatto', sound: false }), true);
  assert.deepEqual(JSON.parse(deskSocket.sent[0] ?? '{}'), {
    t: 'notify',
    title: 'Pausa',
    body: 'Fatto',
    sound: false,
  });

  deskSocket.close(1000, 'away');
  const countAfterDisconnect = logs.length;
  assert.equal(hub.notifyDesktop({ title: 'Dopo', body: 'Offline', sound: true }), false);
  assert.equal(logs.length, countAfterDisconnect);
  assert.equal(
    logs.slice(0, logsBeforeOnline).every((entry) => entry.level !== 'warn' && entry.level !== 'error'),
    true,
  );
});

function sampleTheme(primary: `#${string}`): ThemeValues {
  return {
    mode: 'dark',
    colors: {
      background: '#101418',
      foreground: '#E0E3E8',
      surface: '#1C2024',
      surfaceRaised: '#262A2F',
      muted: '#31353A',
      mutedForeground: '#C0C7CD',
      border: '#40484C',
      primary,
      primaryForeground: '#101418',
      accent: primary,
      success: '#7DD69A',
      danger: '#FFB4AB',
    },
  };
}

void test('R4: caelestia stores last scheme across peer disconnect, persists to caelestia-scheme.json, and handles corrupt file with warn and null', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-caelestia-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const caelestiaPath = join(dir, 'caelestia-scheme.json');
  assert.equal(resolveCaelestiaSchemePath(':memory:'), undefined);
  assert.equal(resolveCaelestiaSchemePath(join(dir, 'hub.db')), caelestiaPath);

  const { db, rows } = setupDb(t, ['pc-1', 'pc-2']);
  const hub = createNodeHub({ db, role: 'primary', caelestiaPath, log: silentLog });
  t.after(() => hub.close());

  assert.equal(hub.caelestia(), null);
  let notifications = 0;
  const unsub = hub.subscribeCaelestia(() => {
    notifications += 1;
  });

  const scheme1 = sampleTheme('#8ECFF2');
  const s1 = new FakeNodeSocket();
  hub.attach({ peerId: rows[0].id, nodeId: 'pc-1', expiresAt: rows[0].expiresAt.getTime() }, s1);
  s1.receive(validHello({ nodeId: 'pc-1' }));
  s1.receive({ t: 'caelestia', scheme: scheme1 });
  assert.deepEqual(hub.caelestia(), scheme1);
  assert.equal(notifications, 1);

  // Duplicate payload must not re-notify subscribers.
  s1.receive({ t: 'caelestia', scheme: scheme1 });
  assert.equal(notifications, 1);

  s1.close(1000, 'offline');
  assert.deepEqual(hub.caelestia(), scheme1);
  assert.deepEqual(JSON.parse(readFileSync(caelestiaPath, 'utf8')), scheme1);

  const scheme2 = sampleTheme('#FFB4AB');
  const s2 = new FakeNodeSocket();
  hub.attach({ peerId: rows[1].id, nodeId: 'pc-2', expiresAt: rows[1].expiresAt.getTime() }, s2);
  s2.receive(validHello({ nodeId: 'pc-2' }));
  s2.receive({ t: 'caelestia', scheme: scheme2 });
  assert.deepEqual(hub.caelestia(), scheme2);
  assert.equal(notifications, 2);

  unsub();

  const reloaded = createNodeHub({ db, role: 'primary', caelestiaPath, log: silentLog });
  t.after(() => reloaded.close());
  assert.deepEqual(reloaded.caelestia(), scheme2);

  writeFileSync(caelestiaPath, 'null', 'utf8');
  const nullWarns: unknown[] = [];
  const nullHub = createNodeHub({
    db,
    role: 'primary',
    caelestiaPath,
    log: { info: () => {}, warn: (obj) => nullWarns.push(obj), error: () => {} },
  });
  t.after(() => nullHub.close());
  assert.equal(nullHub.caelestia(), null);
  assert.equal(nullWarns.length, 0);

  writeFileSync(caelestiaPath, '{corrupt', 'utf8');
  const corruptWarns: unknown[] = [];
  const corruptHub = createNodeHub({
    db,
    role: 'primary',
    caelestiaPath,
    log: { info: () => {}, warn: (obj) => corruptWarns.push(obj), error: () => {} },
  });
  t.after(() => corruptHub.close());
  assert.equal(corruptHub.caelestia(), null);
  assert.equal(corruptWarns.length, 1);

  writeFileSync(caelestiaPath, JSON.stringify({ mode: 'invalid' }), 'utf8');
  const invalidWarns: unknown[] = [];
  const invalidHub = createNodeHub({
    db,
    role: 'primary',
    caelestiaPath,
    log: { info: () => {}, warn: (obj) => invalidWarns.push(obj), error: () => {} },
  });
  t.after(() => invalidHub.close());
  assert.equal(invalidHub.caelestia(), null);
  assert.equal(invalidWarns.length, 1);
});

void test('onCapability emits once when a peer starts advertising a capability', (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  let fires = 0;
  const unsub = hub.onCapability('local-llm', () => {
    fires++;
  });

  const s1 = new FakeNodeSocket();
  hub.attach(peer, s1);
  s1.receive(validHello({ capabilities: ['desktop'] }));
  assert.equal(fires, 0);

  const s2 = new FakeNodeSocket();
  hub.attach(peer, s2);
  s2.receive(validHello({ capabilities: ['desktop', 'local-llm'] }));
  assert.equal(fires, 1);

  const s3 = new FakeNodeSocket();
  hub.attach(peer, s3);
  s3.receive(validHello({ capabilities: ['desktop', 'local-llm'] }));
  assert.equal(fires, 1);

  s3.close(1000, 'offline');

  const s4 = new FakeNodeSocket();
  hub.attach(peer, s4);
  s4.receive(validHello({ capabilities: ['desktop', 'local-llm'] }));
  assert.equal(fires, 2);

  unsub();
  s4.close(1000, 'offline');
  const s5 = new FakeNodeSocket();
  hub.attach(peer, s5);
  s5.receive(validHello({ capabilities: ['desktop', 'local-llm'] }));
  assert.equal(fires, 2);
});

void test('B1: node-hub serializes assistant-ask per link, aborts on cancel, and aborts on close', async (t) => {
  const { db, rows } = setupDb(t);
  const logs: Array<Record<string, unknown>> = [];
  const hub = createNodeHub({
    db,
    role: 'primary',
    hubVersion: '1.0.0',
    buildId: 'abc',
    log: { info: (obj) => logs.push(obj), warn: (obj) => logs.push(obj), error: (obj) => logs.push(obj) },
  });
  t.after(() => hub.close());

  let activeCalls = 0;
  let maxConcurrent = 0;
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let notifyFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    notifyFirstStarted = resolve;
  });
  let notifyThirdStarted!: () => void;
  const thirdStarted = new Promise<void>((resolve) => {
    notifyThirdStarted = resolve;
  });
  let thirdAborted = false;

  hub.setAssistantAsk(async (text, signal) => {
    activeCalls += 1;
    maxConcurrent = Math.max(maxConcurrent, activeCalls);
    try {
      if (text === 'SECRET_FIRST') {
        notifyFirstStarted();
        await firstBlocked;
        return { steps: [], text: 'SECRET_ANSWER_ONE' };
      }
      if (text === 'abort-me-on-close') {
        notifyThirdStarted();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              thirdAborted = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      }
      return { steps: [], text: `saw ${text}` };
    } finally {
      activeCalls -= 1;
    }
  });

  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };
  const s1 = new FakeNodeSocket();
  hub.attach(peer, s1);
  s1.receive(validHello());

  s1.receive({ t: 'assistant-ask', reqId: 'ask-1', text: 'SECRET_FIRST' });
  s1.receive({ t: 'assistant-ask', reqId: 'ask-2-cancel', text: 'cancelled-while-queued' });
  s1.receive({ t: 'assistant-ask', reqId: 'ask-3-close', text: 'abort-me-on-close' });

  await firstStarted;
  assert.equal(activeCalls, 1);

  s1.receive({ t: 'cancel', reqId: 'ask-2-cancel' });
  releaseFirst();
  await thirdStarted;

  assert.equal(maxConcurrent, 1);
  assert.equal(s1.sent.length, 1);
  assert.deepEqual(JSON.parse(s1.sent[0] ?? '{}'), {
    t: 'assistant-res',
    reqId: 'ask-1',
    ok: true,
    answer: { steps: [], text: 'SECRET_ANSWER_ONE' },
  });

  s1.close(1000, 'bye');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(thirdAborted, true);
  assert.equal(activeCalls, 0);

  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes('SECRET_FIRST'), false);
  assert.equal(serializedLogs.includes('SECRET_ANSWER_ONE'), false);
});

void test('186: report invokes only meta.nodeReport procedures, warns on non-reportable or failed actions, and keeps socket open', async (t) => {
  const { db, rows } = setupDb(t);
  const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const hub = createNodeHub({
    db,
    role: 'primary',
    hubVersion: '1.0.0',
    buildId: 'abc',
    log: {
      info: () => {},
      warn: (obj, msg) => warnings.push({ obj, msg }),
      error: () => {},
    },
  });
  t.after(() => hub.close());

  const invoked: Array<{ action: string; input: unknown }> = [];
  const testRouter = router({
    demo: router({
      allowed: protectedProcedure
        .meta({ label: 'Allowed', description: 'Allowed report action', nodeReport: true, pageOnly: true })
        .mutation(() => {}),
      disallowed: protectedProcedure.meta({ label: 'Disallowed', description: 'Normal mutation' }).mutation(() => {}),
      failing: protectedProcedure
        .meta({ label: 'Failing', description: 'Throws validation error', nodeReport: true, pageOnly: true })
        .mutation(() => {}),
    }),
  });
  hub.setReportTarget({
    router: testRouter,
    invokeAction: async (action, input) => {
      invoked.push({ action, input });
      if (action === 'demo.failing') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid input' });
      }
    },
  });

  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };
  const s1 = new FakeNodeSocket();
  hub.attach(peer, s1);
  s1.receive(validHello());

  s1.receive({ t: 'report', action: 'demo.allowed', input: { id: 'abcdefghijk' } });
  s1.receive({ t: 'report', action: 'demo.disallowed', input: { secret: 'do-not-log' } });
  s1.receive({ t: 'report', action: 'demo.missing', input: {} });
  s1.receive({ t: 'report', action: 'demo.failing', input: { bad: 'payload-secret' } });

  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(invoked, [
    { action: 'demo.allowed', input: { id: 'abcdefghijk' } },
    { action: 'demo.failing', input: { bad: 'payload-secret' } },
  ]);
  assert.equal(s1.readyState, 1);
  assert.deepEqual(s1.closedWith, []);
  assert.equal(warnings.length, 3);
  assert.equal(warnings[0]?.msg, 'Dropped node report: action not marked nodeReport');
  assert.equal(warnings[0]?.obj.action, 'demo.disallowed');
  assert.equal(warnings[1]?.msg, 'Dropped node report: action not marked nodeReport');
  assert.equal(warnings[1]?.obj.action, 'demo.missing');
  assert.equal(warnings[2]?.msg, 'Node report action failed');
  assert.equal(warnings[2]?.obj.action, 'demo.failing');
  assert.equal(warnings[2]?.obj.code, 'BAD_REQUEST');
  const serializedWarnings = JSON.stringify(warnings);
  assert.equal(serializedWarnings.includes('do-not-log'), false);
  assert.equal(serializedWarnings.includes('payload-secret'), false);
});

void test('A2: a protocol 5 peer is refused 4409 and a capability-only subscription forwards its pc caller', async (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };

  const old = new FakeNodeSocket();
  hub.attach(peer, old);
  old.receive(validHello({ protocol: 5 }));
  assert.equal(old.closedWith[0]?.code, 4409);

  const socket = new FakeNodeSocket();
  hub.attach(peer, socket);
  socket.receive(validHello());
  const stop = hub.openSubscription({
    moduleName: '',
    capability: 'desktop',
    path: 'voice.onState',
    caller: { kind: 'pc' },
    onData: () => {},
    onError: () => {},
  });
  const frame = socket.sent
    .map((raw) => primaryFrameSchema.parse(JSON.parse(raw)))
    .find((item) => item.t === 'sub-start');
  assert.deepEqual(
    { ...frame, subId: undefined },
    {
      t: 'sub-start',
      subId: undefined,
      path: 'voice.onState',
      caller: { kind: 'pc' },
    },
  );
  stop();
});

void test('a request too large for one frame is refused here and never sent, so the peer does not drop the link', async (t) => {
  const { db, rows } = setupDb(t);
  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc', log: silentLog });
  t.after(() => hub.close());
  const socket = new FakeNodeSocket();
  hub.attach({ peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() }, socket);
  socket.receive(validHello({ capabilities: ['desktop', 'local-llm'] }));
  const before = socket.sent.length;
  const big = 'x'.repeat(1 << 20);
  await assert.rejects(
    hub.request({
      moduleName: 'audio',
      path: 'audio.setOutput',
      kind: 'mutation',
      input: { big },
      caller: { kind: 'owner' },
      timeoutMs: 1_000,
    }),
    { code: 'PAYLOAD_TOO_LARGE' },
  );
  await assert.rejects(hub.llmFetch({ url: 'http://127.0.0.1:8080/v1/chat/completions', method: 'POST', body: big }), {
    code: 'PAYLOAD_TOO_LARGE',
  });
  assert.equal(socket.sent.length, before);
  assert.equal(socket.readyState, 1);
});

void test('A1/A2: node-hub drops bad search rows, cancels superseded search, and never logs query or titles', async (t) => {
  const { db, rows } = setupDb(t);
  const logs: Array<Record<string, unknown>> = [];
  const hub = createNodeHub({
    db,
    role: 'primary',
    hubVersion: '1.0.0',
    buildId: 'abc',
    log: { info: (obj) => logs.push(obj), warn: (obj) => logs.push(obj), error: (obj) => logs.push(obj) },
  });
  t.after(() => hub.close());

  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstAborted = false;

  hub.setSearch(async (query, signal) => {
    if (query === 'SECRET_OLD_QUERY') {
      return await new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            firstAborted = true;
            resolve([]);
          },
          { once: true },
        );
        void firstBlocked.then(() =>
          resolve([
            {
              module: 'notes',
              title: 'SECRET_OLD_TITLE',
              excerpt: 'stale',
              day: '2026-12-01',
              href: '/desk?module=notes',
            },
          ]),
        );
      });
    }
    return [
      {
        module: 'study',
        title: 'SECRET_NEW_TITLE',
        excerpt: 'ok',
        day: '2026-12-20',
        href: '/desk?module=study',
      },
      {
        module: 'notes',
        title: 'BAD_FOREIGN_HREF',
        excerpt: 'drop',
        day: null,
        href: 'https://evil.example/desk',
      },
    ];
  });

  const peer = { peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() };
  const socket = new FakeNodeSocket();
  hub.attach(peer, socket);
  socket.receive(validHello());

  socket.receive({ t: 'search-ask', reqId: 's-old', query: 'SECRET_OLD_QUERY' });
  socket.receive({ t: 'search-ask', reqId: 's-new', query: 'SECRET_NEW_QUERY' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseFirst();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(firstAborted, true);
  assert.equal(socket.sent.length, 1);
  assert.deepEqual(JSON.parse(socket.sent[0] ?? '{}'), {
    t: 'search-res',
    reqId: 's-new',
    ok: true,
    rows: [
      {
        module: 'study',
        title: 'SECRET_NEW_TITLE',
        excerpt: 'ok',
        day: '2026-12-20',
        href: '/desk?module=study',
      },
    ],
  });

  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes('SECRET_OLD_QUERY'), false);
  assert.equal(serializedLogs.includes('SECRET_NEW_QUERY'), false);
  assert.equal(serializedLogs.includes('SECRET_OLD_TITLE'), false);
  assert.equal(serializedLogs.includes('SECRET_NEW_TITLE'), false);
  assert.equal(serializedLogs.includes('BAD_FOREIGN_HREF'), false);
});

void test(
  'A1/A2: node-hub answers bar-ask once per frame, passes error codes, caps the answer and logs no payload',
  { timeout: 5_000 },
  async (t) => {
    const { db, rows } = setupDb(t);
    const logs: Array<Record<string, unknown>> = [];
    const collect = (obj: Record<string, unknown>) => logs.push(obj);
    const hub = createNodeHub({
      db,
      role: 'primary',
      hubVersion: '1.0.0',
      buildId: 'abc',
      log: { info: collect, warn: collect, error: collect },
    });
    t.after(() => hub.close());

    const calls: Array<{ path: string; input: unknown }> = [];
    let release = () => {};
    let slowAborted = false;
    hub.setBar(async (path, input, signal) => {
      calls.push({ path, input });
      if (path === 'demo.refused') throw new TRPCError({ code: 'FORBIDDEN', message: 'Not from the bar' });
      if (path === 'demo.big') return 'x'.repeat(5_000);
      if (path === 'demo.slow') {
        signal.addEventListener('abort', () => (slowAborted = true), { once: true });
        await new Promise<void>((resolve) => (release = resolve));
      }
      return { secret: 'SECRET_ANSWER' };
    });

    const socket = new FakeNodeSocket();
    hub.attach({ peerId: rows[0].id, nodeId: 'pc-main', expiresAt: rows[0].expiresAt.getTime() }, socket);
    socket.receive(validHello());
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
    const answers = () => socket.sent.map((raw): unknown => JSON.parse(raw));

    // A slow call is not cancelled by the ones behind it, unlike the search.
    socket.receive({ t: 'bar-ask', reqId: 'b-slow', path: 'demo.slow' });
    socket.receive({ t: 'bar-ask', reqId: 'b-ok', path: 'demo.ok', input: { secret: 'SECRET_INPUT' } });
    await flush();
    assert.deepEqual(answers(), [{ t: 'bar-res', reqId: 'b-ok', ok: true, data: { secret: 'SECRET_ANSWER' } }]);
    assert.equal(slowAborted, false);
    assert.deepEqual(calls.at(-1), { path: 'demo.ok', input: { secret: 'SECRET_INPUT' } });

    socket.receive({ t: 'cancel', reqId: 'b-slow' });
    release();
    await flush();
    assert.equal(slowAborted, true);
    assert.equal(socket.sent.length, 1);

    socket.receive({ t: 'bar-ask', reqId: 'b-no', path: 'demo.refused' });
    socket.receive({ t: 'bar-ask', reqId: 'b-big', path: 'demo.big' });
    await flush();
    const byId = new Map(
      socket.sent.map((raw) => {
        const frame = primaryFrameSchema.parse(JSON.parse(raw));
        return ['reqId' in frame ? frame.reqId : '', frame] as const;
      }),
    );
    assert.deepEqual(byId.get('b-no'), {
      t: 'bar-res',
      reqId: 'b-no',
      ok: false,
      code: 'FORBIDDEN',
      message: 'Not from the bar',
    });
    const big = byId.get('b-big');
    assert.ok(big?.t === 'bar-res' && !big.ok);
    assert.equal(big.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(socket.readyState, 1);
    assert.equal(calls.length, 4);

    for (const [path, outcome] of [
      ['demo.ok', 'ok'],
      ['demo.refused', 'error'],
    ])
      assert.ok(
        logs.some((entry) => entry.path === path && entry.outcome === outcome && typeof entry.durationMs === 'number'),
        `log for ${path}`,
      );
    assert.equal(/SECRET_|xxxx/.test(JSON.stringify(logs)), false);
  },
);
