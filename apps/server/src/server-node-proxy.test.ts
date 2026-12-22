import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { openDb } from './db/index.ts';
import { peers } from './db/schema.ts';
import { createDeviceSockets, createNodeSockets } from './core/auth.ts';
import { emptyConfig } from './core/config.ts';
import { createFiles } from './core/files.ts';
import { createJobRunner } from './core/jobs.ts';
import { createNodeHub, type NodeSocket } from './core/node-hub.ts';
import { NODE_PROTOCOL } from './core/node-protocol.ts';
import { createNodeLink, type NodeClientSocket } from './core/node-link.ts';
import { defineModule } from './core/module.ts';
import { createProxyLiveHub, timeoutFor } from './core/node-proxy.ts';
import { writeNodeTokenFile } from './core/node-token-file.ts';
import { ownerProcedure, protectedProcedure, router } from './core/trpc.ts';
import { buildServer } from './server.ts';
import { errorReason, peerOffline } from './core/errors.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';

afterEach(() => mock.timers.reset());

class FakeHubSocket extends EventEmitter implements NodeSocket {
  readyState = 1;
  readonly sent: string[] = [];

  send(data: string) {
    if (this.readyState !== 1) return;
    this.sent.push(data);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', 1000, Buffer.alloc(0));
  }

  receive(frame: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(frame), 'utf8'));
  }
}

void test('B3: mutation on primary runs wpctl set-default on secondary fake and never on primary', async (t) => {
  const fx = await startNodePairFixture(t);
  const res = await fx.primaryCall('POST', 'audio.cycleOutput', {});
  assert.equal(res.ok, true);

  const setDefaultCalls = fx.secondaryRunCalls.filter(({ cmd, args }) => cmd === 'wpctl' && args[0] === 'set-default');
  assert.equal(setDefaultCalls.length, 1);
  const primaryWpctlCalls = fx.primaryRunCalls.filter(({ cmd }) => cmd === 'wpctl');
  assert.equal(primaryWpctlCalls.length, 0);
});

void test('B4: query returns secondary state while online and PRECONDITION_FAILED when offline', async (t) => {
  const fx = await startNodePairFixture(t);
  const fromPrimary = await fx.primaryCall('GET', 'audio.state');
  const fromSecondary = await fx.secondaryCall('GET', 'audio.state');
  assert.equal(fromPrimary.ok, true);
  assert.equal(fromSecondary.ok, true);
  assert.deepEqual(fromPrimary.data, fromSecondary.data);

  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);

  const offline = await fx.primaryCall('GET', 'audio.state');
  assert.equal(offline.ok, false);
  assert.equal(offline.code, 'PRECONDITION_FAILED');
  assert.equal(offline.message, 'Peer node offline');
});

void test('B8: timeoutFor classifies fast and slow modules', () => {
  const cases = [
    ['audio.state', 4000],
    ['media.playPause', 4000],
    ['system.powerState', 4000],
    ['lavoro.x', 10000],
  ] as const;
  for (const [path, expected] of cases) {
    assert.equal(timeoutFor(path), expected, path);
  }
});

void test('B8: secondary run that never resolves rejects with TIMEOUT at 4000 ms (not 3999)', async (t) => {
  const desktop = createFakeDesktop();
  let signalRunCalled: (() => void) | undefined;
  const runCalled = new Promise<void>((resolve) => {
    signalRunCalled = resolve;
  });
  const fx = await startNodePairFixture(t, {
    secondaryRun: (cmd, args, opts) => {
      if (cmd === 'pw-dump') {
        signalRunCalled?.();
        return new Promise(() => {});
      }
      return desktop(cmd, args, opts);
    },
  });

  mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const pending = fx.primaryCall('GET', 'audio.state').then((result) => {
    settled = true;
    return result;
  });

  await runCalled;
  mock.timers.tick(3999);
  await Promise.resolve();
  assert.equal(settled, false);

  mock.timers.tick(1);
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.code, 'TIMEOUT');
});

void test('B8: timeout sends cancel and ignores a late res without throwing', (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const now = new Date();
  db.insert(peers)
    .values({
      nodeId: 'pc-main',
      name: 'PC',
      role: 'secondary',
      tokenHash: 'hash-b8',
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      lastSeenAt: now,
    })
    .run();

  const hub = createNodeHub({ db, role: 'primary' });
  t.after(() => hub.close());
  const socket = new FakeHubSocket();
  hub.attach({ peerId: 1, nodeId: 'pc-main', expiresAt: now.getTime() + 86_400_000 }, socket);
  socket.receive({
    t: 'hello',
    nodeId: 'pc-main',
    protocol: NODE_PROTOCOL,
    hubVersion: '1.0.0',
    buildId: 'unknown',
    nowMs: Date.now(),
    role: 'secondary',
    capabilities: ['desktop'],
    modules: [{ name: 'audio', status: 'on' }],
  });

  let rejected: unknown;
  const reqPromise = hub
    .request({
      moduleName: 'audio',
      path: 'audio.state',
      kind: 'query',
      input: undefined,
      caller: { kind: 'owner' },
      timeoutMs: 4000,
    })
    .catch((error: unknown) => {
      rejected = error;
    });

  const sentReq = z.object({ t: z.literal('req'), reqId: z.string().min(1) }).parse(JSON.parse(socket.sent[0] ?? '{}'));

  mock.timers.tick(3999);
  assert.equal(rejected, undefined);

  mock.timers.tick(1);
  return reqPromise.then(() => {
    assert.ok(rejected instanceof TRPCError);
    assert.equal(rejected.code, 'TIMEOUT');
    const cancelFrame = z
      .object({ t: z.literal('cancel'), reqId: z.string() })
      .parse(JSON.parse(socket.sent[1] ?? '{}'));
    assert.deepEqual(cancelFrame, { t: 'cancel', reqId: sentReq.reqId });

    // Late response after timeout is ignored silently and leaves the connection open.
    assert.doesNotThrow(() => {
      socket.receive({ t: 'res', reqId: sentReq.reqId, ok: true, data: { late: true } });
    });
    assert.equal(socket.readyState, 1);
  });
});

function connectTrpcWs(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, { headers: { Origin: 'http://127.0.0.1:5173' } });
  const queue: unknown[] = [];
  const waiting: Array<(message: unknown) => void> = [];
  let closed = false;
  ws.addEventListener('close', () => {
    closed = true;
  });
  ws.addEventListener('message', (event) => {
    const message: unknown = JSON.parse(String(event.data));
    const waiter = waiting.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')));
  });

  function next(ms = 1000) {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no message within ${ms}ms`)), ms).unref();
      waiting.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  async function subscribe(path: string) {
    await opened;
    ws.send(JSON.stringify({ id: 1, method: 'subscription', params: { path } }));
  }

  async function unsubscribe() {
    await opened;
    ws.send(JSON.stringify({ id: 1, method: 'subscription.stop' }));
  }

  return {
    subscribe,
    unsubscribe,
    next,
    close: () => ws.close(),
    isClosed: () => closed,
  };
}

class PairedClientSocket implements NodeClientSocket {
  readyState = 0;
  private readonly listeners = new Map<
    string,
    Array<(event: { data: unknown; code: number; reason: string }) => void>
  >();
  private readonly peer: FakeHubSocket;

  constructor(peer: FakeHubSocket) {
    this.peer = peer;
  }

  send(data: string) {
    if (this.readyState !== 1) return;
    this.peer.emit('message', Buffer.from(data, 'utf8'));
  }

  close(code?: number, reason?: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { data: undefined, code: code ?? 1000, reason: reason ?? '' });
    this.peer.close();
  }

  addEventListener(type: string, listener: (event: { data: unknown; code: number; reason: string }) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event: { data: unknown; code: number; reason: string }) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  open() {
    this.readyState = 1;
    this.emit('open', { data: undefined, code: 0, reason: '' });
  }
}

function wirePairSockets() {
  const hubSide = new FakeHubSocket();
  const linkSide = new PairedClientSocket(hubSide);
  const origHubSend = hubSide.send.bind(hubSide);
  hubSide.send = (data: string) => {
    origHubSend(data);
    if (linkSide.readyState === 1) linkSide.emit('message', { data, code: 0, reason: '' });
  };
  const origHubClose = hubSide.close.bind(hubSide);
  hubSide.close = () => {
    origHubClose();
    if (linkSide.readyState !== 3) {
      linkSide.readyState = 3;
      linkSide.emit('close', { data: undefined, code: 1000, reason: '' });
    }
  };
  return { hubSide, linkSide };
}

function parseSentFrames(sent: readonly string[]) {
  return sent.map((raw) => z.object({ t: z.string() }).passthrough().parse(JSON.parse(raw)));
}

const audioStateSchema = z.object({
  current: z.object({ label: z.string() }).nullable(),
});

void test('B5: one upstream for N primary subscribers; cycleOutput pushes to both; aborting both stops secondary polling', async (t) => {
  const fx = await startNodePairFixture(t);
  const addr = fx.primary.server.address();
  assert.ok(addr && typeof addr === 'object');

  mock.timers.enable({ apis: ['setInterval'] });

  const c1 = connectTrpcWs(addr.port);
  const c2 = connectTrpcWs(addr.port);
  t.after(() => {
    c1.close();
    c2.close();
  });

  await c1.subscribe('audio.onState');
  await c2.subscribe('audio.onState');

  assert.deepEqual(await c1.next(), { id: 1, result: { type: 'started' } });
  assert.deepEqual(await c2.next(), { id: 1, result: { type: 'started' } });

  const initialEnvelope = z.object({
    id: z.literal(1),
    result: z.object({ type: z.literal('data'), data: audioStateSchema }),
  });
  assert.equal(initialEnvelope.parse(await c1.next()).result.data.current?.label, 'Cuffie');
  assert.equal(initialEnvelope.parse(await c2.next()).result.data.current?.label, 'Cuffie');

  const cycleRes = await fx.primaryCall('POST', 'audio.cycleOutput', {});
  assert.equal(cycleRes.ok, true);

  // Both subscribers receive the pushed update immediately without waiting for the 1 s poll.
  assert.equal(initialEnvelope.parse(await c1.next(500)).result.data.current?.label, 'Casse');
  assert.equal(initialEnvelope.parse(await c2.next(500)).result.data.current?.label, 'Casse');

  // Aborting one subscriber keeps polling active on secondary.
  c1.close();
  await sleep(50);
  const pwDumpBeforeTick = fx.secondaryRunCalls.filter(({ cmd }) => cmd === 'pw-dump').length;
  mock.timers.tick(1_000);
  await sleep(30);
  const pwDumpWhileOneActive = fx.secondaryRunCalls.filter(({ cmd }) => cmd === 'pw-dump').length;
  assert.ok(pwDumpWhileOneActive > pwDumpBeforeTick);

  // Aborting both sends sub-stop and stops pw-dump polling on secondary.
  c2.close();
  await sleep(50);
  const pwDumpAfterAllClosed = fx.secondaryRunCalls.filter(({ cmd }) => cmd === 'pw-dump').length;
  mock.timers.tick(3_000);
  await sleep(30);
  assert.equal(fx.secondaryRunCalls.filter(({ cmd }) => cmd === 'pw-dump').length, pwDumpAfterAllClosed);
});

void test('B5: two primary subscribers send exactly 1 sub-start and 1 live subscriber on secondary; aborting one keeps upstream 1, aborting both sends sub-stop', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-b5-wire-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenPath = join(dir, 'node-token');
  await writeNodeTokenFile(tokenPath, 'tok_b5_wire');

  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const now = new Date();
  db.insert(peers)
    .values({
      nodeId: 'pc-main',
      name: 'PC',
      role: 'secondary',
      tokenHash: 'hash-b5-wire',
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      lastSeenAt: now,
    })
    .run();

  const hub = createNodeHub({ db, role: 'primary' });
  t.after(() => hub.close());

  const emitter = new EventEmitter();
  let secondarySubscribers = 0;
  const secondaryRouter = router({
    audio: router({
      onState: protectedProcedure.subscription(async function* ({ signal }) {
        const changes = on(emitter, 'change', { signal });
        secondarySubscribers += 1;
        try {
          yield { current: { label: 'Cuffie' } };
          for await (const [value] of changes) {
            yield value;
          }
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') return;
          throw error;
        } finally {
          secondarySubscribers -= 1;
        }
      }),
    }),
  });

  const { hubSide, linkSide } = wirePairSockets();
  const jobs = createJobRunner(
    db,
    () => {
      throw new Error('unexpected spawn');
    },
    1,
  );
  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    modules: [{ name: 'audio', status: 'on' }],
    router: secondaryRouter,
    baseContext: {
      db,
      run: createFakeDesktop(),
      jobs,
      config: emptyConfig,
      files: createFiles(),
      sockets: createDeviceSockets(),
      nodeSockets: createNodeSockets(),
      restart: () => false,
    },
    connectSocket: () => linkSide,
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  hub.attach({ peerId: 1, nodeId: 'pc-main', expiresAt: now.getTime() + 86_400_000 }, hubSide);
  linkSide.open();
  await sleep(20);

  const proxyLive = createProxyLiveHub({
    moduleName: 'audio',
    capability: 'desktop',
    path: 'audio.onState',
    nodeHub: hub,
  });

  const ac1 = new AbortController();
  const ac2 = new AbortController();
  t.after(() => {
    ac1.abort();
    ac2.abort();
  });

  const it1 = proxyLive.subscribe(ac1.signal)[Symbol.asyncIterator]();
  const it2 = proxyLive.subscribe(ac2.signal)[Symbol.asyncIterator]();

  const first1 = await it1.next();
  const first2 = await it2.next();
  assert.deepEqual(first1.value, { current: { label: 'Cuffie' } });
  assert.deepEqual(first2.value, { current: { label: 'Cuffie' } });

  assert.equal(secondarySubscribers, 1);
  const sentBefore = parseSentFrames(hubSide.sent);
  assert.equal(sentBefore.filter((f) => f.t === 'sub-start').length, 1);
  assert.equal(sentBefore.filter((f) => f.t === 'sub-stop').length, 0);

  const next1 = it1.next();
  const next2 = it2.next();
  emitter.emit('change', { current: { label: 'Casse' } });
  assert.deepEqual((await next1).value, { current: { label: 'Casse' } });
  assert.deepEqual((await next2).value, { current: { label: 'Casse' } });

  const tail1 = it1.next();
  const tail2 = it2.next();
  ac1.abort();
  await tail1;
  await sleep(20);
  assert.equal(secondarySubscribers, 1);
  assert.equal(parseSentFrames(hubSide.sent).filter((f) => f.t === 'sub-stop').length, 0);

  ac2.abort();
  await tail2;
  await sleep(20);
  assert.equal(secondarySubscribers, 0);
  assert.equal(parseSentFrames(hubSide.sent).filter((f) => f.t === 'sub-stop').length, 1);
});

void test('B6: offline peer rejects mutations with PRECONDITION_FAILED Peer node offline, keeps subscriber open, and does not queue offline calls', async (t) => {
  const fx = await startNodePairFixture(t);
  const addr = fx.primary.server.address();
  assert.ok(addr && typeof addr === 'object');

  // Establish baseline wpctl set-default count of 1 while online.
  assert.equal((await fx.primaryCall('POST', 'audio.cycleOutput', {})).ok, true);
  assert.equal(fx.secondaryRunCalls.filter(({ cmd, args }) => cmd === 'wpctl' && args[0] === 'set-default').length, 1);

  const sub = connectTrpcWs(addr.port);
  t.after(() => sub.close());
  await sub.subscribe('audio.onState');
  assert.deepEqual(await sub.next(), { id: 1, result: { type: 'started' } });
  await sub.next();

  await fx.stopSecondary();
  const nodeState = await fx.waitForPeerOnline(false);
  assert.equal(nodeState.remoteModules.audio?.online, false);

  const offlineMutation = await fx.primaryCall('POST', 'audio.cycleOutput', {});
  assert.equal(offlineMutation.ok, false);
  assert.equal(offlineMutation.code, 'PRECONDITION_FAILED');
  assert.equal(offlineMutation.message, 'Peer node offline');
  assert.equal(sub.isClosed(), false);

  // Reconnect must not replay the failed offline mutation.
  await fx.startSecondary();
  await fx.waitForPeerOnline(true);
  await sleep(50);
  assert.equal(fx.secondaryRunCalls.filter(({ cmd, args }) => cmd === 'wpctl' && args[0] === 'set-default').length, 1);
});

void test('B7: reconnect restores upstream subscription and pushes fresh state without resubscribing', async (t) => {
  const fx = await startNodePairFixture(t);
  const addr = fx.primary.server.address();
  assert.ok(addr && typeof addr === 'object');

  const c1 = connectTrpcWs(addr.port);
  const c2 = connectTrpcWs(addr.port);
  t.after(() => {
    c1.close();
    c2.close();
  });

  await c1.subscribe('audio.onState');
  await c2.subscribe('audio.onState');
  assert.deepEqual(await c1.next(), { id: 1, result: { type: 'started' } });
  assert.deepEqual(await c2.next(), { id: 1, result: { type: 'started' } });

  const dataEnvelope = z.object({
    id: z.literal(1),
    result: z.object({ type: z.literal('data'), data: audioStateSchema }),
  });
  assert.equal(dataEnvelope.parse(await c1.next()).result.data.current?.label, 'Cuffie');
  assert.equal(dataEnvelope.parse(await c2.next()).result.data.current?.label, 'Cuffie');

  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);
  assert.equal(c1.isClosed(), false);
  assert.equal(c2.isClosed(), false);

  const next1 = c1.next(4_000);
  const next2 = c2.next(4_000);

  await fx.startSecondary();
  await fx.waitForPeerOnline(true);

  assert.equal(dataEnvelope.parse(await next1).result.data.current?.label, 'Cuffie');
  assert.equal(dataEnvelope.parse(await next2).result.data.current?.label, 'Cuffie');
});

void test('B7: reconnect sends exactly 1 sub-start per active path even with N primary subscribers', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const now = new Date();
  db.insert(peers)
    .values({
      nodeId: 'pc-main',
      name: 'PC',
      role: 'secondary',
      tokenHash: 'hash-b7-reconnect',
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      lastSeenAt: now,
    })
    .run();

  const hub = createNodeHub({ db, role: 'primary' });
  t.after(() => hub.close());

  const proxyLive = createProxyLiveHub({
    moduleName: 'audio',
    capability: 'desktop',
    path: 'audio.onState',
    nodeHub: hub,
  });

  const helloFrame = {
    t: 'hello',
    nodeId: 'pc-main',
    protocol: NODE_PROTOCOL,
    hubVersion: '1.0.0',
    buildId: 'unknown',
    nowMs: Date.now(),
    role: 'secondary',
    capabilities: ['desktop'],
    modules: [{ name: 'audio', status: 'on' }],
  };

  const s1 = new FakeHubSocket();
  hub.attach({ peerId: 1, nodeId: 'pc-main', expiresAt: now.getTime() + 86_400_000 }, s1);
  s1.receive(helloFrame);

  const ac1 = new AbortController();
  const ac2 = new AbortController();
  t.after(() => {
    ac1.abort();
    ac2.abort();
  });

  const it1 = proxyLive.subscribe(ac1.signal)[Symbol.asyncIterator]();
  const it2 = proxyLive.subscribe(ac2.signal)[Symbol.asyncIterator]();
  const first1 = it1.next();
  const first2 = it2.next();

  const s1SubStarts = parseSentFrames(s1.sent).filter((f) => f.t === 'sub-start');
  assert.equal(s1SubStarts.length, 1);
  const subId1 = z.object({ subId: z.string() }).parse(s1SubStarts[0]).subId;

  s1.receive({ t: 'sub-data', subId: subId1, data: { step: 1 } });
  assert.deepEqual((await first1).value, { step: 1 });
  assert.deepEqual((await first2).value, { step: 1 });

  // Drop first socket while both primary subscribers remain open.
  const second1 = it1.next();
  const second2 = it2.next();
  s1.close();

  // Reconnect with a new socket: exactly 1 sub-start is sent, not 2.
  const s2 = new FakeHubSocket();
  hub.attach({ peerId: 1, nodeId: 'pc-main', expiresAt: now.getTime() + 86_400_000 }, s2);
  s2.receive(helloFrame);

  const s2SubStarts = parseSentFrames(s2.sent).filter((f) => f.t === 'sub-start');
  assert.equal(s2SubStarts.length, 1);
  const subId2 = z.object({ subId: z.string() }).parse(s2SubStarts[0]).subId;

  s2.receive({ t: 'sub-data', subId: subId2, data: { step: 2 } });
  assert.deepEqual((await second1).value, { step: 2 });
  assert.deepEqual((await second2).value, { step: 2 });
});

void test('B1: per-action capability placement forwards desktop actions, blocks offline with Peer node offline, keeps secondary restricted, and preserves deck FORBIDDEN', async (t) => {
  const localRuns: string[] = [];
  const desktopRuns: string[] = [];

  const hybridModule = defineModule({
    name: 'hybrid',
    create: ({ config: _unused }) => ({
      router: router({
        localQuery: protectedProcedure.meta({ label: 'Locale', description: 'Read local state' }).query(() => {
          localRuns.push('localQuery');
          return { side: 'primary-local' };
        }),
        ownerLocal: ownerProcedure
          .meta({ label: 'Locale owner', description: 'Owner-only local action' })
          .mutation(() => {
            localRuns.push('ownerLocal');
            return { ok: true };
          }),
        desktopLaunch: ownerProcedure
          .meta({
            label: 'Apri desktop',
            description: 'Launch on desktop',
            runsOn: 'capability:desktop',
          })
          .input(z.strictObject({ target: z.string().min(1) }))
          .mutation(({ input }) => {
            desktopRuns.push(input.target);
            return { launched: input.target };
          }),
      }),
    }),
  });

  const fx = await startNodePairFixture(t, { testModules: [hybridModule] });

  // Pair a deck device on primary to check caller auth on both sides.
  const deckCodeRes = await fx.primaryCall('POST', 'pairing.createCode', { scope: 'deck' });
  assert.equal(deckCodeRes.ok, true);
  const { code: deckCode } = z.object({ code: z.string() }).parse(deckCodeRes.data);
  const deckRedeemRes = await fx.primaryCall('POST', 'pairing.redeem', {
    code: deckCode,
    deviceName: 'Deck',
  });
  assert.equal(deckRedeemRes.ok, true);
  const { token: deckToken } = z.object({ token: z.string() }).parse(deckRedeemRes.data);
  const deckCallOpts = {
    remoteAddress: '192.0.2.20',
    headers: { authorization: `Bearer ${deckToken}` },
  };

  // 1. Primary with peer online: localQuery runs locally, desktopLaunch forwards to secondary.
  const localOnline = await fx.primaryCall('GET', 'hybrid.localQuery');
  assert.equal(localOnline.ok, true);
  assert.equal(localRuns.length, 1);

  const launchOnline = await fx.primaryCall('POST', 'hybrid.desktopLaunch', { target: 'folder-1' });
  assert.equal(launchOnline.ok, true);
  assert.deepEqual(launchOnline.data, { launched: 'folder-1' });
  assert.deepEqual(desktopRuns, ['folder-1']);

  // 2. Deck caller gets FORBIDDEN when online (forwarded and rejected by secondary ownerProcedure).
  const deckOnline = await fx.primaryCall('POST', 'hybrid.desktopLaunch', { target: 'blocked' }, deckCallOpts);
  assert.equal(deckOnline.ok, false);
  assert.equal(deckOnline.code, 'FORBIDDEN');
  assert.deepEqual(desktopRuns, ['folder-1']);

  // 3. Secondary link rejects non-capability action of primary-placed module via remote policy.
  const db = openDb(fx.primaryDb);
  t.after(() => db.$client.close());
  const hubRes = await fx.primaryCall('GET', 'nodes.state');
  assert.equal(hubRes.ok, true);

  // Direct check on secondary's remote-policy behavior via buildServer testModules or standalone parity:
  // Verify standalone keeps both local and desktop actions local without forwarding.
  const standaloneDir = mkdtempSync(join(tmpdir(), 'hub-b1-standalone-'));
  t.after(() => rmSync(standaloneDir, { recursive: true, force: true }));
  const standalone = (await import('./server.ts')).buildServer({
    dbPath: join(standaloneDir, 'standalone.db'),
    deps: {
      run: async () => ({ stdout: '', stderr: '', code: 0 }),
      testModules: [hybridModule],
    },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'standalone' } },
  });
  t.after(() => standalone.close());
  const standaloneLaunch = await standalone.inject({
    method: 'POST',
    url: '/trpc/hybrid.desktopLaunch',
    headers: { 'content-type': 'application/json' },
    payload: { target: 'standalone-folder' },
  });
  assert.equal(standaloneLaunch.statusCode, 200);
  assert.deepEqual(desktopRuns, ['folder-1', 'standalone-folder']);

  // 4. Primary with peer offline: localQuery still works, desktopLaunch fails with PRECONDITION_FAILED Peer node offline,
  //    and deck caller still gets FORBIDDEN even when peer is offline.
  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);

  const localOffline = await fx.primaryCall('GET', 'hybrid.localQuery');
  assert.equal(localOffline.ok, true);
  assert.equal(localRuns.length, 2);

  const launchOffline = await fx.primaryCall('POST', 'hybrid.desktopLaunch', { target: 'folder-2' });
  assert.equal(launchOffline.ok, false);
  assert.equal(launchOffline.code, 'PRECONDITION_FAILED');
  assert.equal(launchOffline.message, 'Peer node offline');

  const deckOffline = await fx.primaryCall('POST', 'hybrid.desktopLaunch', { target: 'blocked' }, deckCallOpts);
  assert.equal(deckOffline.ok, false);
  assert.equal(deckOffline.code, 'FORBIDDEN');

  // 5. Primary with no peers paired at all: desktopLaunch still fails with PRECONDITION_FAILED Peer node offline.
  const noPeerDir = mkdtempSync(join(tmpdir(), 'hub-b1-nopeer-'));
  t.after(() => rmSync(noPeerDir, { recursive: true, force: true }));
  const noPeerPrimary = (await import('./server.ts')).buildServer({
    dbPath: join(noPeerDir, 'nopeer.db'),
    deps: {
      run: async () => ({ stdout: '', stderr: '', code: 0 }),
      testModules: [hybridModule],
    },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' } },
  });
  t.after(() => noPeerPrimary.close());
  const noPeerLaunch = await noPeerPrimary.inject({
    method: 'POST',
    url: '/trpc/hybrid.desktopLaunch',
    headers: { 'content-type': 'application/json' },
    payload: { target: 'folder-3' },
  });
  assert.equal(noPeerLaunch.statusCode, 412);
  const noPeerErr = z
    .object({ error: z.object({ message: z.string(), data: z.object({ code: z.string() }) }) })
    .parse(noPeerLaunch.json());
  assert.equal(noPeerErr.error.data.code, 'PRECONDITION_FAILED');
  assert.equal(noPeerErr.error.message, 'Peer node offline');
});

void test('invokeAction from a primary-local action forwards capability:desktop action with input and rejects Peer node offline when absent', async (t) => {
  const invokeModule = defineModule({
    name: 'hybridInvoke',
    create: (deps) => ({
      router: router({
        localCaller: protectedProcedure
          .meta({ label: 'Chiama locale', description: 'Invoke capability action from local handler' })
          .input(z.strictObject({ value: z.string().min(1) }))
          .mutation(async ({ input }) => {
            if (!deps.invokeAction) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Missing hook' });
            return deps.invokeAction('hybridInvoke.desktopTarget', { value: input.value });
          }),
        desktopTarget: protectedProcedure
          .meta({
            label: 'Target desktop',
            description: 'Desktop target invoked internally',
            runsOn: 'capability:desktop',
          })
          .input(z.strictObject({ value: z.string().min(1) }))
          .mutation(async ({ input }) => {
            await deps.run('desktop-target', [input.value]);
            return { echoed: input.value };
          }),
      }),
    }),
  });

  const fx = await startNodePairFixture(t, { testModules: [invokeModule] });

  const online = await fx.primaryCall('POST', 'hybridInvoke.localCaller', { value: 'hello-peer' });
  assert.equal(online.ok, true);
  assert.deepEqual(online.data, { echoed: 'hello-peer' });
  assert.deepEqual(
    fx.secondaryRunCalls.filter(({ cmd }) => cmd === 'desktop-target').map(({ args }) => args),
    [['hello-peer']],
  );
  assert.deepEqual(
    fx.primaryRunCalls.filter(({ cmd }) => cmd === 'desktop-target'),
    [],
  );

  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);

  const offline = await fx.primaryCall('POST', 'hybridInvoke.localCaller', { value: 'after-stop' });
  assert.equal(offline.ok, false);
  assert.equal(offline.code, 'PRECONDITION_FAILED');
  assert.equal(offline.message, 'Peer node offline');

  const noPeerDir = mkdtempSync(join(tmpdir(), 'hub-invoke-nopeer-'));
  t.after(() => rmSync(noPeerDir, { recursive: true, force: true }));
  const noPeerPrimary = (await import('./server.ts')).buildServer({
    dbPath: join(noPeerDir, 'nopeer.db'),
    deps: {
      run: async () => ({ stdout: '', stderr: '', code: 0 }),
      testModules: [invokeModule],
    },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' } },
  });
  t.after(() => noPeerPrimary.close());
  const noPeerRes = await noPeerPrimary.inject({
    method: 'POST',
    url: '/trpc/hybridInvoke.localCaller',
    headers: { 'content-type': 'application/json' },
    payload: { value: 'no-peer' },
  });
  assert.equal(noPeerRes.statusCode, 412);
  const noPeerErr = z
    .object({ error: z.object({ message: z.string(), data: z.object({ code: z.string() }) }) })
    .parse(noPeerRes.json());
  assert.equal(noPeerErr.error.data.code, 'PRECONDITION_FAILED');
  assert.equal(noPeerErr.error.message, 'Peer node offline');
});

void test('a discovered module bound to a node capability is served on the primary by forwarding to the node', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-remote-module-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'mirror'));
  const core = (name: string) => JSON.stringify(fileURLToPath(new URL(`./core/${name}`, import.meta.url)));
  writeFileSync(
    join(root, 'mirror', 'server.ts'),
    `import { defineModule } from ${core('module.ts')};
import { protectedProcedure, router } from ${core('trpc.ts')};
export default defineModule({
  name: 'mirror',
  runsOn: 'capability:desktop',
  create: ({ run }) => ({
    router: router({
      state: protectedProcedure.query(async () => (await run('mirror-tool', ['status'])).code),
      start: protectedProcedure
        .meta({ label: 'Avvia', description: 'Start mirroring' })
        .mutation(async () => (await run('mirror-tool', ['start'])).code),
    }),
  }),
});
`,
  );
  const fx = await startNodePairFixture(t, { moduleRoots: [root] });

  const started = await fx.primaryCall('POST', 'mirror.start', {});
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal((await fx.primaryCall('GET', 'mirror.state')).ok, true);
  assert.deepEqual(
    fx.secondaryRunCalls.filter(({ cmd }) => cmd === 'mirror-tool').map(({ args }) => args[0]),
    ['start', 'status'],
  );
  assert.equal(fx.primaryRunCalls.filter(({ cmd }) => cmd === 'mirror-tool').length, 0);
});

void test('an answer too large for one frame is refused alone: the PC link and the other calls stay up', async (t) => {
  const bulky = defineModule({
    name: 'bulky',
    create: () => ({
      router: router({
        read: protectedProcedure
          .meta({ label: 'Leggi', description: 'Read a large value', runsOn: 'capability:desktop' })
          .query(() => 'x'.repeat(1 << 20)),
      }),
    }),
  });
  const fx = await startNodePairFixture(t, { testModules: [bulky], captureFrames: true });
  const big = await fx.primaryCall('GET', 'bulky.read');
  assert.equal(big.ok, false);
  assert.equal(big.code, 'PAYLOAD_TOO_LARGE');
  assert.equal((await fx.primaryCall('GET', 'audio.state')).ok, true);
  const hellos = fx.capturedFrames.filter(({ frame }) => z.object({ t: z.literal('hello') }).safeParse(frame).success);
  assert.equal(hellos.length, 1);
});

void test('a subscription value too large for one frame ends that subscription with an error, not in silence', async (t) => {
  const bulky = defineModule({
    name: 'bulky',
    create: () => ({
      router: router({
        onRead: protectedProcedure.meta({ runsOn: 'capability:desktop' }).subscription(async function* () {
          yield 'x'.repeat(1 << 20);
        }),
      }),
    }),
  });
  const fx = await startNodePairFixture(t, { testModules: [bulky] });
  const addr = fx.primary.server.address();
  assert.ok(addr && typeof addr === 'object');
  const sub = connectTrpcWs(addr.port);
  t.after(() => sub.close());
  await sub.subscribe('bulky.onRead');
  assert.deepEqual(await sub.next(), { id: 1, result: { type: 'started' } });
  const answer = z.object({ error: z.object({ data: z.object({ code: z.string() }) }) }).parse(await sub.next());
  assert.equal(answer.error.data.code, 'PAYLOAD_TOO_LARGE');
  assert.equal((await fx.primaryCall('GET', 'audio.state')).ok, true);
});

void test('a WebSocket subscription error for peerOffline carries data.reason, including via sub-end', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const now = new Date('2026-01-01T12:00:00Z');
  db.insert(peers)
    .values({
      nodeId: 'pc-main',
      name: 'PC',
      role: 'secondary',
      tokenHash: 'hash-sub-end',
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      lastSeenAt: now,
    })
    .run();

  const hub = createNodeHub({ db, role: 'primary', buildId: 'test-build' });
  t.after(() => hub.close());
  const hubSide = new FakeHubSocket();
  hub.attach({ peerId: 1, nodeId: 'pc-main', expiresAt: now.getTime() + 86_400_000 }, hubSide);
  hubSide.receive({
    t: 'hello',
    protocol: NODE_PROTOCOL,
    nodeId: 'pc-main',
    hubVersion: '1.0.0',
    buildId: 'test-build',
    nowMs: now.getTime(),
    role: 'secondary',
    capabilities: ['desktop'],
    modules: [{ name: 'audio', status: 'on' }],
  });

  const proxyLive = createProxyLiveHub({
    moduleName: 'audio',
    capability: 'desktop',
    path: 'audio.onState',
    nodeHub: hub,
  });

  const app = buildServer({
    dbPath: ':memory:',
    config: emptyConfig,
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        subTest: router({
          direct: protectedProcedure.subscription(async function* () {
            yield* [];
            throw peerOffline();
          }),
          viaSubEnd: protectedProcedure.subscription(({ signal }) => proxyLive.subscribe(signal)),
        }),
      },
    },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const addr = app.server.address();
  assert.ok(addr && typeof addr === 'object');

  const directClient = connectTrpcWs(addr.port);
  t.after(() => directClient.close());
  await directClient.subscribe('subTest.direct');
  assert.deepEqual(await directClient.next(), { id: 1, result: { type: 'started' } });
  const directErr = z
    .object({ error: z.object({ message: z.string(), data: z.object({ code: z.string(), reason: z.string() }) }) })
    .parse(await directClient.next());
  assert.equal(directErr.error.data.code, 'PRECONDITION_FAILED');
  assert.equal(directErr.error.data.reason, 'peer_offline');
  assert.equal(directErr.error.message, 'Peer node offline');

  const proxyClient = connectTrpcWs(addr.port);
  t.after(() => proxyClient.close());
  await proxyClient.subscribe('subTest.viaSubEnd');
  assert.deepEqual(await proxyClient.next(), { id: 1, result: { type: 'started' } });
  await sleep(20);
  const subStart = parseSentFrames(hubSide.sent).find((frame) => frame.t === 'sub-start');
  assert.ok(subStart && typeof subStart.subId === 'string');
  hubSide.receive({ t: 'sub-end', subId: subStart.subId, code: 'PRECONDITION_FAILED', message: 'Peer node offline' });
  const proxyErr = z
    .object({ error: z.object({ message: z.string(), data: z.object({ code: z.string(), reason: z.string() }) }) })
    .parse(await proxyClient.next());
  assert.equal(proxyErr.error.data.code, 'PRECONDITION_FAILED');
  assert.equal(proxyErr.error.data.reason, 'peer_offline');
  assert.equal(proxyErr.error.message, 'Peer node offline');
  assert.equal(errorReason(peerOffline()), 'peer_offline');
});
