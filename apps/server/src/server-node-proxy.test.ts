import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { afterEach, mock, test } from 'node:test';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { openDb } from './db/index.ts';
import { peers } from './db/schema.ts';
import { createNodeHub, type NodeSocket } from './core/node-hub.ts';
import { timeoutFor } from './core/node-proxy.ts';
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
    protocol: 1,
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
