import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, mock, test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { z } from 'zod';
import { openDb } from '../db/index.ts';
import { peers } from '../db/schema.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { createDeviceSockets, createNodeSockets } from './auth.ts';
import { createRemoteLlmFetch } from './llm-remote.ts';
import { createNodeHub, type NodeSocket } from './node-hub.ts';
import { hostLocalProcedure, protectedProcedure, router } from './trpc.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { buildServer } from '../server.ts';
import { emptyConfig, type Config } from './config.ts';
import { consumeAsyncIterable, createNodeLink, type NodeClientSocket } from './node-link.ts';
import { NODE_PROTOCOL } from './node-protocol.ts';
import { writeNodeTokenFile } from './node-token-file.ts';
import { localChatStream, localUrl } from './llm-http.ts';

process.env.NODE_ENV = 'test';

type FakeSocketEvent = { data: unknown; code: number; reason: string };

class FakeClientSocket implements NodeClientSocket {
  readyState = 0;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly sent: string[] = [];
  readonly closedWith: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, Array<(event: FakeSocketEvent) => void>>();

  constructor(url: string, headers: Record<string, string>) {
    this.url = url;
    this.headers = headers;
  }

  send(data: string) {
    if (this.readyState !== 1) return;
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith.push({ code, reason });
    this.emit('close', { data: undefined, code: code ?? 1000, reason: reason ?? '' });
  }

  addEventListener(type: string, listener: (event: FakeSocketEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  private emit(type: string, event: FakeSocketEvent) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  open() {
    this.readyState = 1;
    this.emit('open', { data: undefined, code: 0, reason: '' });
  }

  receive(frame: unknown) {
    const raw = typeof frame === 'string' ? frame : JSON.stringify(frame);
    this.emit('message', { data: raw, code: 0, reason: '' });
  }

  drop(code: number, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { data: undefined, code, reason });
  }
}

async function createTokenFixture(t: test.TestContext, token = 'tok_a16_secret_value'): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'hub-node-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenPath = join(dir, 'node-token');
  await writeNodeTokenFile(tokenPath, token);
  return tokenPath;
}

afterEach(() => {
  mock.timers.reset();
});

void test('A16: sends hello on open, replies pong to ping, and reconnects after exact reconnectMs on 1006', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const token = 'tok_a16_reconnect';
  const tokenPath = await createTokenFixture(t, token);
  const sockets: FakeClientSocket[] = [];

  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    reconnectMs: 5_000,
    hubVersion: '1.0.0',
    buildId: 'abc123def456',
    modules: [
      { name: 'audio', status: 'on' },
      { name: 'notes', status: 'on' },
    ],
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, 'wss://hub.example.test/node/ws');
  assert.deepEqual(sockets[0].headers, { Authorization: `Bearer ${token}` });

  sockets[0].open();
  assert.equal(sockets[0].sent.length, 1);
  assert.deepEqual(JSON.parse(sockets[0].sent[0]), {
    t: 'hello',
    nodeId: 'pc-main',
    protocol: NODE_PROTOCOL,
    hubVersion: '1.0.0',
    buildId: 'abc123def456',
    nowMs: 1_700_000_000_000,
    role: 'secondary',
    capabilities: ['desktop'],
    modules: [
      { name: 'audio', status: 'on' },
      { name: 'notes', status: 'on' },
    ],
  });

  sockets[0].receive({ t: 'ping' });
  assert.deepEqual(JSON.parse(sockets[0].sent[1]), { t: 'pong' });

  sockets[0].drop(1006);
  mock.timers.tick(4_999);
  assert.equal(sockets.length, 1);

  mock.timers.tick(1);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.equal(sockets[1].sent.length, 1);
  assert.equal(JSON.parse(sockets[1].sent[0]).t, 'hello');
  assert.equal(JSON.parse(sockets[1].sent[0]).nowMs, 1_700_000_005_000);
});

void test('A16: close 4401 stops retrying and logs one fixed line without token', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const token = 'tok_a16_revoked_secret';
  const tokenPath = await createTokenFixture(t, token);
  const sockets: FakeClientSocket[] = [];
  const logs: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];

  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    reconnectMs: 5_000,
    log: {
      info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => logs.push({ level: 'error', obj, msg }),
    },
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  sockets[0].open();
  sockets[0].drop(4401, 'Node revoked');

  mock.timers.tick(60_000);
  assert.equal(sockets.length, 1);
  const errorLogs = logs.filter((entry) => entry.level === 'error');
  assert.equal(errorLogs.length, 1);
  assert.equal(errorLogs[0].msg, 'Node link rejected: token revoked or expired');
  assert.equal(JSON.stringify(logs).includes(token), false);
});

void test('A16: close 4409 stops retrying (version mismatch is not transient)', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const tokenPath = await createTokenFixture(t, 'tok_a16_version');
  const sockets: FakeClientSocket[] = [];
  const logs: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];

  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    reconnectMs: 5_000,
    log: {
      info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => logs.push({ level: 'error', obj, msg }),
    },
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  sockets[0].open();
  sockets[0].drop(4409, 'Version mismatch');

  mock.timers.tick(60_000);
  assert.equal(sockets.length, 1);
  const errorLogs = logs.filter((entry) => entry.level === 'error');
  assert.equal(errorLogs.length, 1);
  assert.equal(errorLogs[0].msg, 'Node link rejected: protocol or version mismatch');
});

void test('A16: 13 000 ms without a ping closes and reconnects', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const tokenPath = await createTokenFixture(t, 'tok_a16_watchdog');
  const sockets: FakeClientSocket[] = [];

  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    reconnectMs: 5_000,
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  sockets[0].open();

  // Ping at 10_000 ms resets the 13_000 ms silence window.
  mock.timers.tick(10_000);
  assert.equal(sockets[0].readyState, 1);
  sockets[0].receive({ t: 'ping' });

  mock.timers.tick(12_999);
  assert.equal(sockets[0].readyState, 1);
  assert.equal(sockets.length, 1);

  mock.timers.tick(1);
  assert.equal(sockets[0].readyState, 3);
  assert.equal(sockets[0].closedWith[0]?.code, 4000);

  mock.timers.tick(4_999);
  assert.equal(sockets.length, 1);

  mock.timers.tick(1);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.equal(JSON.parse(sockets[1].sent[0]).t, 'hello');
});

void test('A16: real Node WebSocket connects to primary /node/ws with Bearer token and completes hello', async (t) => {
  const primaryConfig: Config = {
    ...emptyConfig,
    server: { ...emptyConfig.server, role: 'primary' },
  };
  const app = buildServer({ dbPath: ':memory:', config: primaryConfig, deps: { buildId: 'abc123def456' } });
  const port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  t.after(() => app.close());

  const envelope = z.object({ result: z.object({ data: z.unknown() }) });
  const codeRes = await app.inject({
    method: 'POST',
    url: '/trpc/pairing.createCode',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ scope: 'node' }),
  });
  const code = z.object({ code: z.string() }).parse(envelope.parse(codeRes.json()).result.data).code;
  const redeemRes = await app.inject({
    method: 'POST',
    url: '/trpc/pairing.redeemNode',
    remoteAddress: '192.0.2.20',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ code, nodeId: 'pc-main', name: 'PC Main' }),
  });
  const token = z.object({ token: z.string() }).parse(envelope.parse(redeemRes.json()).result.data).token;

  const tokenPath = await createTokenFixture(t, token);
  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: `http://127.0.0.1:${port}`,
    tokenPath,
    hubVersion: '1.0.0',
    buildId: 'abc123def456',
    modules: [{ name: 'audio', status: 'on' }],
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const stateRes = await app.inject({ method: 'GET', url: '/trpc/nodes.state' });
    const state = z
      .object({
        peers: z.array(z.object({ nodeId: z.string(), online: z.boolean(), capabilities: z.array(z.string()) })),
      })
      .parse(envelope.parse(stateRes.json()).result.data);
    if (state.peers[0]?.online) {
      assert.deepEqual(state.peers[0].capabilities, ['desktop']);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('peer did not come online');
});

void test('B1: node link executes req frames via callTRPCProcedure, maps callers, and honours cancel', async (t) => {
  const tokenPath = await createTokenFixture(t);
  const sockets: FakeClientSocket[] = [];
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const seenSignals: AbortSignal[] = [];
  let seenClient: unknown;
  const appRouter = router({
    echo: protectedProcedure.input(z.object({ text: z.string() })).query(({ input, ctx }) => {
      seenClient = ctx.client;
      return { text: input.text };
    }),
    hang: protectedProcedure.mutation(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          if (signal) seenSignals.push(signal);
          signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        }),
    ),
  });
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
    router: appRouter,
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
    allowedModules: ['echo', 'hang'],
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  const ws = sockets[0];
  ws.open();

  ws.receive({
    t: 'req',
    reqId: 'r-1',
    path: 'echo',
    kind: 'query',
    input: { text: 'ciao' },
    caller: { kind: 'owner' },
    timeoutMs: 4000,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(ws.sent[1]), { t: 'res', reqId: 'r-1', ok: true, data: { text: 'ciao' } });
  const mappedClient = z.object({ kind: z.literal('device'), scope: z.literal('owner-desk') }).parse(seenClient);
  assert.equal(mappedClient.scope, 'owner-desk');

  ws.receive({
    t: 'req',
    reqId: 'r-2',
    path: 'hang',
    kind: 'mutation',
    input: null,
    caller: { kind: 'device', scope: 'deck' },
    timeoutMs: 4000,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(seenSignals[0]?.aborted, false);

  ws.receive({ t: 'cancel', reqId: 'r-2' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(seenSignals[0]?.aborted, true);
  // Cancelled request must not send a late res frame.
  assert.equal(ws.sent.length, 2);
});

void test('B5/B7: node link handles sub-start with deck caller, streams sub-data, stops on sub-stop, and closes 4400 on oversized frame', async (t) => {
  const tokenPath = await createTokenFixture(t);
  const sockets: FakeClientSocket[] = [];
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const emitter = new EventEmitter();
  let activeCount = 0;
  let seenClient: unknown;
  let signalAborted = false;

  const appRouter = router({
    audio: router({
      onState: protectedProcedure.subscription(async function* ({ ctx, signal }) {
        seenClient = ctx.client;
        activeCount += 1;
        signal?.addEventListener(
          'abort',
          () => {
            signalAborted = true;
          },
          { once: true },
        );
        try {
          yield { step: 1 };
          for await (const [value] of on(emitter, 'tick', { signal })) {
            yield value;
          }
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') return;
          throw error;
        } finally {
          activeCount -= 1;
        }
      }),
    }),
  });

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
    router: appRouter,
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
    allowedModules: ['audio'],
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  const ws = sockets[0];
  ws.open();

  ws.receive({ t: 'sub-start', subId: 'sub-1', path: 'audio.onState' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(activeCount, 1);
  assert.deepEqual(z.object({ kind: z.literal('device'), scope: z.literal('deck') }).parse(seenClient), {
    kind: 'device',
    scope: 'deck',
  });
  assert.deepEqual(JSON.parse(ws.sent[1]), { t: 'sub-data', subId: 'sub-1', data: { step: 1 } });

  emitter.emit('tick', { step: 2 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(ws.sent[2]), { t: 'sub-data', subId: 'sub-1', data: { step: 2 } });

  ws.receive({ t: 'sub-stop', subId: 'sub-1' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(signalAborted, true);
  assert.equal(activeCount, 0);
  emitter.emit('tick', { step: 3 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ws.sent.length, 3);

  ws.receive(
    JSON.stringify({
      t: 'req',
      reqId: 'r-big',
      path: 'echo',
      kind: 'query',
      input: 'x'.repeat(1024 * 1024 + 1),
      caller: { kind: 'owner' },
      timeoutMs: 4000,
    }),
  );
  assert.equal(ws.closedWith[0]?.code, 4400);
});

void test('B9/B10: node link maps agent callers without agentRequest and enforces default remotePolicy on req and sub-start', async (t) => {
  const tokenPath = await createTokenFixture(t);
  const sockets: FakeClientSocket[] = [];
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let seenCtx: { client: unknown; agentRequest: unknown } | undefined;

  const appRouter = router({
    audio: router({
      state: protectedProcedure.query(({ ctx }) => {
        seenCtx = { client: ctx.client, agentRequest: ctx.agentRequest };
        return { ok: true };
      }),
    }),
    settings: router({
      save: protectedProcedure.mutation(() => ({ ok: true })),
    }),
    notes: router({
      add: protectedProcedure.mutation(() => ({ ok: true })),
      onOpen: protectedProcedure.subscription(async function* () {}),
    }),
  });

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
    router: appRouter,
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
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  const ws = sockets[0];
  ws.open();

  ws.receive({
    t: 'req',
    reqId: 'r-agent',
    path: 'audio.state',
    kind: 'query',
    input: null,
    caller: { kind: 'agent', name: 'Claude' },
    timeoutMs: 4000,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(ws.sent[1]), { t: 'res', reqId: 'r-agent', ok: true, data: { ok: true } });
  assert.deepEqual(seenCtx?.client, { kind: 'agent', agentId: 0, name: 'Claude' });
  assert.equal(seenCtx?.agentRequest, undefined);

  ws.receive({
    t: 'req',
    reqId: 'r-settings',
    path: 'settings.save',
    kind: 'mutation',
    input: null,
    caller: { kind: 'owner' },
    timeoutMs: 4000,
  });
  ws.receive({
    t: 'req',
    reqId: 'r-notes',
    path: 'notes.add',
    kind: 'mutation',
    input: null,
    caller: { kind: 'owner' },
    timeoutMs: 4000,
  });
  ws.receive({
    t: 'sub-start',
    subId: 'sub-notes',
    path: 'notes.onOpen',
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(JSON.parse(ws.sent[2]).code, 'FORBIDDEN');
  assert.equal(JSON.parse(ws.sent[3]).code, 'FORBIDDEN');
  assert.equal(JSON.parse(ws.sent[4]).t, 'sub-end');
  assert.equal(JSON.parse(ws.sent[4]).code, 'FORBIDDEN');
});

void test('R1: invalid notify frame with 121-char title closes 4400', async (t) => {
  const tokenPath = await createTokenFixture(t);
  const sockets: FakeClientSocket[] = [];
  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  const ws = sockets[0];
  ws.open();
  ws.receive({ t: 'notify', title: 'a'.repeat(121), body: 'ok', sound: true });
  assert.equal(ws.closedWith[0]?.code, 4400);
});

void test('R3: notify frame invokes onNotify and failures log warn without closing link', async (t) => {
  const tokenPath = await createTokenFixture(t);
  const sockets: FakeClientSocket[] = [];
  const warns: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const received: Array<{ title: string; body: string; sound: boolean }> = [];
  let attempt = 0;

  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    log: {
      info: () => {},
      warn: (obj, msg) => warns.push({ obj, msg }),
      error: () => {},
    },
    onNotify: (notification) => {
      received.push(notification);
      attempt += 1;
      if (attempt === 2) throw new Error('sync boom');
      if (attempt === 3) return Promise.reject(new Error('async boom'));
      return undefined;
    },
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  const ws = sockets[0];
  ws.open();

  ws.receive({ t: 'notify', title: 'Uno', body: 'ok', sound: true });
  ws.receive({ t: 'notify', title: 'Due', body: 'sync', sound: false });
  ws.receive({ t: 'notify', title: 'Tre', body: 'async', sound: true });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(received, [
    { title: 'Uno', body: 'ok', sound: true },
    { title: 'Due', body: 'sync', sound: false },
    { title: 'Tre', body: 'async', sound: true },
  ]);
  assert.equal(warns.length, 2);
  assert.equal(ws.closedWith.length, 0);
  assert.equal(ws.readyState, 1);
});

void test('R4: caelestia push opens theme.onCaelestia on open, deduplicates, stops on close, and restarts on reconnect', async (t) => {
  const tokenPath = await createTokenFixture(t);
  const sockets: FakeClientSocket[] = [];
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const emitter = new EventEmitter();
  let activeSubs = 0;
  let abortedCount = 0;
  let seenClient: unknown;

  const schemeA = {
    mode: 'dark' as const,
    colors: {
      background: '#101418',
      foreground: '#E0E3E8',
      surface: '#1C2024',
      surfaceRaised: '#262A2F',
      muted: '#31353A',
      mutedForeground: '#C0C7CD',
      border: '#40484C',
      primary: '#8ECFF2',
      primaryForeground: '#101418',
      accent: '#8ECFF2',
      success: '#7DD69A',
      danger: '#FFB4AB',
    },
  };
  const schemeB = { ...schemeA, colors: { ...schemeA.colors, primary: '#FFB4AB' } };

  const appRouter = router({
    theme: router({
      onCaelestia: protectedProcedure.subscription(async function* ({ ctx, signal }) {
        seenClient = ctx.client;
        activeSubs += 1;
        signal?.addEventListener('abort', () => {
          abortedCount += 1;
        });
        yield schemeA;
        try {
          for await (const [nextScheme] of on(emitter, 'scheme', { signal })) {
            yield nextScheme;
          }
        } finally {
          activeSubs -= 1;
        }
      }),
    }),
  });

  const jobs = createJobRunner(
    db,
    () => {
      throw new Error('unexpected spawn');
    },
    1,
  );
  const baseContext = {
    db,
    run: createFakeDesktop(),
    jobs,
    config: emptyConfig,
    files: createFiles(),
    sockets: createDeviceSockets(),
    nodeSockets: createNodeSockets(),
    restart: () => false,
  };

  // Without theme module on, opening the socket never starts theme.onCaelestia.
  const disabledLink = createNodeLink({
    nodeId: 'pc-disabled',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    modules: [{ name: 'audio', status: 'on' }],
    router: appRouter,
    baseContext,
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => disabledLink.stop());
  assert.equal(await disabledLink.start(), true);
  sockets[0].open();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(activeSubs, 0);
  assert.equal(sockets[0].sent.length, 1);

  sockets.length = 0;
  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    reconnectMs: 25,
    modules: [{ name: 'theme', status: 'on' }],
    router: appRouter,
    baseContext,
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  const ws1 = sockets[0];
  ws1.open();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(activeSubs, 1);
  assert.deepEqual(seenClient && typeof seenClient === 'object' ? { ...seenClient, expiresAt: 0 } : null, {
    kind: 'device',
    deviceId: 0,
    expiresAt: 0,
    scope: 'owner-desk',
  });
  assert.deepEqual(JSON.parse(ws1.sent[1] ?? '{}'), { t: 'caelestia', scheme: schemeA });

  // Emitting the identical scheme deduplicates.
  emitter.emit('scheme', { ...schemeA, colors: { ...schemeA.colors } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ws1.sent.length, 2);

  emitter.emit('scheme', schemeB);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(ws1.sent[2] ?? '{}'), { t: 'caelestia', scheme: schemeB });

  // Closing the socket aborts the subscription cleanly, and reconnect starts a fresh push.
  ws1.close(1006, 'lost');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(abortedCount, 1);
  assert.equal(activeSubs, 0);
  const ws2 = sockets[1];
  assert.ok(ws2);
  ws2.open();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(activeSubs, 1);
  assert.deepEqual(JSON.parse(ws2.sent[1] ?? '{}'), { t: 'caelestia', scheme: schemeA });
});

void test('secondary re-probes a local LLM that was not ready at start and re-announces local-llm', async (t) => {
  const tokenPath = await createTokenFixture(t, 'tok_llm_late');
  const sockets: FakeClientSocket[] = [];
  let ready = false;
  const link = createNodeLink({
    nodeId: 'pc-late-llm',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    reconnectMs: 5,
    probeRetryMs: 5,
    probeLocalLlm: async () => ready,
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());
  assert.equal(await link.start(), true);
  sockets[0].open();
  assert.deepEqual(JSON.parse(sockets[0].sent[0] ?? '{}').capabilities, []);

  ready = true;
  while (sockets.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(sockets[0].closedWith, [{ code: 1000, reason: 'Local LLM ready' }]);
  sockets[1].open();
  assert.deepEqual(JSON.parse(sockets[1].sent[0] ?? '{}').capabilities, ['local-llm']);
  assert.equal(sockets.length, 2);
});

void test('A3: secondary advertises local-llm only when probe succeeds, serializes llm-fetch, checks allowlist, and forwards cancel', async (t) => {
  const tokenPath = await createTokenFixture(t, 'tok_llm_link');
  const sockets: FakeClientSocket[] = [];
  const logs: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];
  const log = {
    info: (obj: Record<string, unknown>, msg: string) => logs.push({ level: 'info', obj, msg }),
    warn: (obj: Record<string, unknown>, msg: string) => logs.push({ level: 'warn', obj, msg }),
    error: (obj: Record<string, unknown>, msg: string) => logs.push({ level: 'error', obj, msg }),
  };

  const probeFalseLink = createNodeLink({
    nodeId: 'pc-no-llm',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    probeLocalLlm: async () => false,
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => probeFalseLink.stop());
  assert.equal(await probeFalseLink.start(), true);
  sockets[0].open();
  assert.deepEqual(JSON.parse(sockets[0].sent[0] ?? '{}').capabilities, []);

  sockets.length = 0;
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
  let callNum = 0;
  const seenHeaders: Array<RequestInit['headers'] | undefined> = [];
  const seenBodies: Array<RequestInit['body'] | undefined> = [];

  const link = createNodeLink({
    nodeId: 'pc-llm',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    probeLocalLlm: async () => true,
    llmFetch: async (url, init) => {
      callNum += 1;
      seenHeaders.push(init?.headers);
      seenBodies.push(init?.body);
      activeCalls += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCalls);
      try {
        if (callNum === 1) {
          notifyFirstStarted();
          await firstBlocked;
          return new Response('{"first":"SECRET_FIRST"}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === localUrl) {
          return new Promise<Response>((_res, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
      } finally {
        activeCalls -= 1;
      }
    },
    log,
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  const ws = sockets[0];
  ws.open();
  assert.deepEqual(JSON.parse(ws.sent[0] ?? '{}').capabilities, ['local-llm']);

  // Non-allowlisted URL is refused without invoking llmFetch.
  ws.receive({
    t: 'llm-fetch',
    reqId: 'bad-url',
    url: 'http://127.0.0.1:11434/api/tags',
    method: 'GET',
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(ws.sent[1] ?? '{}'), {
    t: 'llm-res',
    reqId: 'bad-url',
    ok: false,
    code: 'FORBIDDEN',
    message: 'LLM URL not allowed',
  });

  // Send two valid calls back-to-back and a third queued call that gets cancelled before running.
  ws.receive({
    t: 'llm-fetch',
    reqId: 'req-1',
    url: localUrl,
    method: 'POST',
    contentType: 'application/json',
    body: '{"prompt":"SECRET_PROMPT_1"}',
  });
  ws.receive({
    t: 'llm-fetch',
    reqId: 'req-queued-cancel',
    url: localUrl,
    method: 'POST',
    body: '{"prompt":"cancelled-before-start"}',
  });
  ws.receive({
    t: 'llm-fetch',
    reqId: 'req-3',
    url: localUrl,
    method: 'POST',
    body: '{"prompt":"abort-in-flight"}',
  });

  await firstStarted;
  assert.equal(activeCalls, 1);
  ws.receive({ t: 'cancel', reqId: 'req-queued-cancel' });
  releaseFirst();
  await new Promise((r) => setTimeout(r, 25));

  // req-1 completed, req-queued-cancel skipped, req-3 is now in flight; cancel req-3.
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(seenHeaders, [{ 'content-type': 'application/json' }, undefined]);
  assert.deepEqual(seenBodies, ['{"prompt":"SECRET_PROMPT_1"}', '{"prompt":"abort-in-flight"}']);
  const res1 = z.record(z.string(), z.unknown()).parse(JSON.parse(ws.sent[2] ?? '{}'));
  assert.equal(res1.t, 'llm-res');
  assert.equal(res1.reqId, 'req-1');
  assert.equal(res1.ok, true);
  assert.equal(res1.status, 200);
  assert.equal(res1.body, '{"first":"SECRET_FIRST"}');

  ws.receive({ t: 'cancel', reqId: 'req-3' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(activeCalls, 0);
  // Cancelled calls emit no llm-res frame.
  assert.equal(ws.sent.length, 3);

  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes('SECRET_PROMPT_1'), false);
  assert.equal(serializedLogs.includes('SECRET_FIRST'), false);
});

void test('B1: askAssistant enforces 45s timeout, sends cancel, and never logs transcript or answer', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const tokenPath = await createTokenFixture(t, 'tok_voice_link');
  const sockets: FakeClientSocket[] = [];
  const logs: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];
  const log = {
    info: (obj: Record<string, unknown>, msg: string) => logs.push({ level: 'info', obj, msg }),
    warn: (obj: Record<string, unknown>, msg: string) => logs.push({ level: 'warn', obj, msg }),
    error: (obj: Record<string, unknown>, msg: string) => logs.push({ level: 'error', obj, msg }),
  };

  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    log,
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(link.isConnected(), false);
  assert.equal(await link.start(), true);
  const ws = sockets[0];
  ws.open();
  assert.equal(link.isConnected(), true);

  const okPromise = link.askAssistant('SECRET_VOICE_TRANSCRIPT');
  const askFrame = z
    .object({ t: z.literal('assistant-ask'), reqId: z.string(), text: z.string() })
    .parse(JSON.parse(ws.sent[1] ?? '{}'));
  assert.equal(askFrame.text, 'SECRET_VOICE_TRANSCRIPT');

  ws.receive({
    t: 'assistant-res',
    reqId: askFrame.reqId,
    ok: true,
    answer: { steps: [], text: 'SECRET_VOICE_ANSWER' },
  });
  assert.deepEqual(await okPromise, { steps: [], text: 'SECRET_VOICE_ANSWER' });

  const timeoutPromise = link.askAssistant('never-answered');
  const timeoutFrame = z
    .object({ t: z.literal('assistant-ask'), reqId: z.string(), text: z.string() })
    .parse(JSON.parse(ws.sent[2] ?? '{}'));

  for (let i = 0; i < 4; i += 1) {
    mock.timers.tick(10_000);
    ws.receive({ t: 'ping' });
  }
  mock.timers.tick(5_000);
  await assert.rejects(timeoutPromise, { code: 'TIMEOUT', message: 'Primary assistant request timed out' });
  const cancelFrames = ws.sent.slice(3).map((raw) => JSON.parse(raw));
  assert.equal(
    cancelFrames.some((frame) => frame.t === 'cancel' && frame.reqId === timeoutFrame.reqId),
    true,
  );

  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes('SECRET_VOICE_TRANSCRIPT'), false);
  assert.equal(serializedLogs.includes('SECRET_VOICE_ANSWER'), false);
  assert.equal(serializedLogs.includes('never-answered'), false);
});

class PairedServerSocket extends EventEmitter implements NodeSocket {
  readyState = 1;
  onSend?: (data: string) => void;

  send(data: string) {
    this.onSend?.(data);
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

async function setupBridgedLlmPair(t: test.TestContext, llmFetch: typeof fetch) {
  const tokenPath = await createTokenFixture(t, 'tok_bridge_llm');
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const now = new Date();
  db.insert(peers)
    .values({
      nodeId: 'pc-main',
      name: 'PC',
      role: 'secondary',
      tokenHash: 'hash-bridge-llm',
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      lastSeenAt: now,
    })
    .run();

  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc' });
  t.after(() => hub.close());

  const serverSock = new PairedServerSocket();
  const sentFromPc: Array<Record<string, unknown>> = [];
  const clientSockets: FakeClientSocket[] = [];

  serverSock.onSend = (data) => {
    clientSockets[0]?.receive(JSON.parse(data));
  };

  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    probeLocalLlm: async () => true,
    llmFetch,
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      const origSend = sock.send.bind(sock);
      sock.send = (data: string) => {
        origSend(data);
        const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(data));
        sentFromPc.push(parsed);
        serverSock.emit('message', data, false);
      };
      clientSockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  assert.equal(await link.start(), true);
  const ws = clientSockets[0];
  hub.attach({ peerId: 1, nodeId: 'pc-main', expiresAt: now.getTime() + 86_400_000 }, serverSock);
  ws.open();
  await new Promise((r) => setTimeout(r, 10));

  return {
    hub,
    ws,
    serverSock,
    sentFromPc,
    remoteFetch: createRemoteLlmFetch(hub),
  };
}

void test('B1: PC streams llm-chunk frames in order and primary assembles full reply', async (t) => {
  const encoder = new TextEncoder();
  const lines = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'Uno, ' } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'due, ' } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'tre.' } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 33 } })}\n\ndata: [DONE]\n\n`,
  ];

  const { remoteFetch, sentFromPc } = await setupBridgedLlmPair(t, async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const line of lines) {
          controller.enqueue(encoder.encode(line));
          await new Promise((r) => setTimeout(r, 5));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  });

  const chunks: string[] = [];
  const res = await localChatStream(remoteFetch, {
    model: 'qwen3.5:27b',
    messages: [{ role: 'user', content: 'conta' }],
    numCtx: 4096,
    onChunk: (chunk) => chunks.push(chunk),
  });

  assert.deepEqual(chunks, ['Uno, ', 'due, ', 'tre.']);
  assert.equal(res.text, chunks.join(''));
  assert.equal(res.promptEvalCount, 33);

  const llmFrames = sentFromPc.filter((frame) => frame.t === 'llm-chunk' || frame.t === 'llm-res');
  assert.equal(llmFrames.filter((frame) => frame.t === 'llm-chunk').length, 3);
  const lastFrame = llmFrames.at(-1);
  assert.equal(lastFrame?.t, 'llm-res');
  assert.equal(lastFrame?.body, '');
});

void test('B2: old PC sending no llm-chunk frames still completes streamed chat via llm-res', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const now = new Date();
  db.insert(peers)
    .values({
      nodeId: 'pc-old',
      name: 'PC Old',
      role: 'secondary',
      tokenHash: 'hash-old-pc',
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      lastSeenAt: now,
    })
    .run();

  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc' });
  t.after(() => hub.close());

  const sock = new PairedServerSocket();
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'Legacy ' } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'PC' } }] })}`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 19 } })}`,
    'data: [DONE]',
  ].join('\n\n');

  sock.onSend = (raw) => {
    const frame = z.object({ t: z.string(), reqId: z.string().optional() }).parse(JSON.parse(raw));
    if (frame.t === 'llm-fetch' && frame.reqId) {
      queueMicrotask(() => {
        sock.emit(
          'message',
          JSON.stringify({
            t: 'llm-res',
            reqId: frame.reqId,
            ok: true,
            status: 200,
            contentType: 'text/event-stream',
            body: sse,
          }),
          false,
        );
      });
    }
  };

  hub.attach({ peerId: 1, nodeId: 'pc-old', expiresAt: now.getTime() + 86_400_000 }, sock);
  sock.emit(
    'message',
    JSON.stringify({
      t: 'hello',
      nodeId: 'pc-old',
      protocol: NODE_PROTOCOL,
      hubVersion: '1.0.0',
      buildId: 'abc',
      nowMs: Date.now(),
      role: 'secondary',
      capabilities: ['local-llm'],
      modules: [],
    }),
    false,
  );

  const chunks: string[] = [];
  const res = await localChatStream(createRemoteLlmFetch(hub), {
    model: 'qwen3.5:27b',
    messages: [{ role: 'user', content: 'ciao' }],
    numCtx: 4096,
    onChunk: (chunk) => chunks.push(chunk),
  });

  assert.deepEqual(chunks, ['Legacy ', 'PC']);
  assert.equal(res.text, 'Legacy PC');
  assert.equal(res.promptEvalCount, 19);
});

void test('B3: aborting stream sends cancel and stops PC local stream with no extra frames', async (t) => {
  const encoder = new TextEncoder();
  let pcStreamCancelled = false;
  let notifyCancelled!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    notifyCancelled = resolve;
  });

  const { remoteFetch, sentFromPc } = await setupBridgedLlmPair(t, async (_url, init) => {
    init?.signal?.addEventListener(
      'abort',
      () => {
        pcStreamCancelled = true;
        notifyCancelled();
      },
      { once: true },
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Part 1 ' } }] })}\n\n`),
        );
      },
      cancel() {
        pcStreamCancelled = true;
        notifyCancelled();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  });

  const abortController = new AbortController();
  const chunks: string[] = [];
  let notifyFirstChunk!: () => void;
  const firstChunk = new Promise<void>((resolve) => {
    notifyFirstChunk = resolve;
  });

  const chatPromise = localChatStream(remoteFetch, {
    model: 'qwen3.5:27b',
    messages: [{ role: 'user', content: 'stream lungo' }],
    numCtx: 4096,
    signal: abortController.signal,
    onChunk: (chunk) => {
      chunks.push(chunk);
      notifyFirstChunk();
    },
  });

  await firstChunk;
  abortController.abort();
  await assert.rejects(chatPromise);
  await cancelled;
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(pcStreamCancelled, true);
  assert.deepEqual(chunks, ['Part 1 ']);
  assert.equal(
    sentFromPc.some((frame) => frame.t === 'llm-res'),
    false,
  );
});

void test('A2: a forged pc caller reaches only voice and catalog paths, as the PC itself', async (t) => {
  const tokenPath = await createTokenFixture(t);
  const sockets: FakeClientSocket[] = [];
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const seen: string[] = [];

  const appRouter = router({
    voice: router({
      state: hostLocalProcedure.query(({ ctx }) => {
        seen.push(ctx.client.kind);
        return { phase: 'idle' };
      }),
      onState: hostLocalProcedure.subscription(async function* ({ ctx }) {
        seen.push(`sub:${ctx.client.kind}`);
        yield { phase: 'idle' };
      }),
    }),
    audio: router({ setVolume: protectedProcedure.mutation(() => ({ ok: true })) }),
    settings: router({ save: protectedProcedure.mutation(() => ({ ok: true })) }),
  });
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
    router: appRouter,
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
    allowedModules: ['audio'],
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());
  assert.equal(await link.start(), true);
  const ws = sockets[0];
  ws.open();

  const ask = async (reqId: string, path: string, kind: 'query' | 'mutation' = 'query') => {
    ws.receive({ t: 'req', reqId, path, kind, input: null, caller: { kind: 'pc' }, timeoutMs: 4000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return z
      .object({ ok: z.boolean(), code: z.string().optional() })
      .parse(ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.t === 'res' && frame.reqId === reqId));
  };
  assert.equal((await ask('p1', 'voice.state')).ok, true);
  assert.deepEqual(seen, ['loopback']);
  for (const [id, path] of [
    ['p2', 'audio.setVolume'],
    ['p3', 'settings.save'],
  ] as const) {
    const res = await ask(id, path, 'mutation');
    assert.deepEqual(res, { ok: false, code: 'FORBIDDEN' });
  }
  // The same voice path stays denied to every other caller, and an unknown path is refused for pc too.
  ws.receive({
    t: 'req',
    reqId: 'p4',
    path: 'voice.state',
    kind: 'query',
    input: null,
    caller: { kind: 'owner' },
    timeoutMs: 4000,
  });
  assert.deepEqual(await ask('p5', 'voice.nope'), { ok: false, code: 'FORBIDDEN' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const owner = z
    .object({ ok: z.boolean(), code: z.string().optional() })
    .parse(ws.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.t === 'res' && frame.reqId === 'p4'));
  assert.deepEqual(owner, { ok: false, code: 'FORBIDDEN' });

  ws.receive({ t: 'sub-start', subId: 's1', path: 'voice.onState', caller: { kind: 'pc' } });
  ws.receive({ t: 'sub-start', subId: 's2', path: 'voice.onState' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(seen, ['loopback', 'sub:loopback']);
});

void test('a long subscription keeps no value it already forwarded, and abort still ends a silent one', async () => {
  setFlagsFromString('--expose-gc');
  const collectGarbage = z.function().parse(runInNewContext('gc'));
  const seen: WeakRef<object>[] = [];
  let returned = 0;
  const iterator: AsyncIterator<unknown> = {
    next: () => {
      // After 200 values the source goes silent, like a module with nothing new to say.
      if (seen.length === 200) return new Promise(() => {});
      const value = { size: seen.length };
      seen.push(new WeakRef(value));
      return Promise.resolve({ done: false, value });
    },
    return: () => {
      returned += 1;
      return Promise.resolve({ done: true, value: undefined });
    },
  };
  const controller = new AbortController();
  let forwarded = 0;
  const running = consumeAsyncIterable(
    iterator,
    controller.signal,
    () => false,
    () => {
      forwarded += 1;
    },
    () => assert.fail('no error expected'),
    () => assert.fail('no end expected'),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(forwarded, 200);
  collectGarbage();
  const kept = seen.filter((ref) => ref.deref() !== undefined).length;
  assert.ok(kept <= 5, `${kept} of 200 values still in memory`);
  controller.abort();
  await running;
  assert.equal(returned, 1);
});

void test('A2: node-link searchBar returns rows, cancels older search, enforces 4s timeout, handles offline, and hides query/title from logs', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const tokenPath = await createTokenFixture(t, 'tok_search_bar');
  const logs: Array<Record<string, unknown>> = [];
  const sockets: FakeClientSocket[] = [];
  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    log: { info: (obj) => logs.push(obj), warn: (obj) => logs.push(obj), error: (obj) => logs.push(obj) },
    connectSocket: (url, init) => {
      const sock = new FakeClientSocket(url, init.headers);
      sockets.push(sock);
      return sock;
    },
  });
  t.after(() => link.stop());

  await assert.rejects(() => link.searchBar('offline'), { code: 'PRECONDITION_FAILED' });

  assert.equal(await link.start(), true);
  const ws = sockets[0];
  ws.open();

  // First search is superseded by the second before answering.
  const firstPromise = link.searchBar('SECRET_QUERY_OLD');
  const firstFrame = z
    .object({ t: z.literal('search-ask'), reqId: z.string(), query: z.string() })
    .parse(JSON.parse(ws.sent[1] ?? '{}'));
  assert.equal(firstFrame.query, 'SECRET_QUERY_OLD');

  const secondPromise = link.searchBar('SECRET_QUERY_NEW');
  await assert.rejects(firstPromise, { name: 'AbortError' });

  const cancelOld = JSON.parse(ws.sent[2] ?? '{}');
  assert.deepEqual(cancelOld, { t: 'cancel', reqId: firstFrame.reqId });
  const secondFrame = z
    .object({ t: z.literal('search-ask'), reqId: z.string(), query: z.string() })
    .parse(JSON.parse(ws.sent[3] ?? '{}'));
  assert.equal(secondFrame.query, 'SECRET_QUERY_NEW');

  // Late response for the old reqId is ignored.
  ws.receive({
    t: 'search-res',
    reqId: firstFrame.reqId,
    ok: true,
    rows: [{ module: 'notes', title: 'STALE', excerpt: '', day: null, href: '/desk' }],
  });

  const expectedRows = [
    {
      module: 'study',
      title: 'SECRET_RESULT_TITLE',
      excerpt: 'capitolo 2',
      day: '2026-12-20',
      href: '/desk?module=study',
    },
  ];
  ws.receive({ t: 'search-res', reqId: secondFrame.reqId, ok: true, rows: expectedRows });
  assert.deepEqual(await secondPromise, expectedRows);

  // Timeout after 4 s sends cancel.
  const timeoutPromise = link.searchBar('never-answers');
  const timeoutFrame = z
    .object({ t: z.literal('search-ask'), reqId: z.string(), query: z.string() })
    .parse(JSON.parse(ws.sent[4] ?? '{}'));
  mock.timers.tick(4_000);
  await assert.rejects(timeoutPromise, { code: 'TIMEOUT' });
  assert.deepEqual(JSON.parse(ws.sent[5] ?? '{}'), { t: 'cancel', reqId: timeoutFrame.reqId });

  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes('SECRET_QUERY_OLD'), false);
  assert.equal(serializedLogs.includes('SECRET_QUERY_NEW'), false);
  assert.equal(serializedLogs.includes('SECRET_RESULT_TITLE'), false);
  assert.equal(serializedLogs.includes('never-answers'), false);
});

void test(
  'A2: node-link barCall pairs answers by reqId, times out at 4s, never resends and logs no payload',
  { timeout: 5_000 },
  async (t) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const tokenPath = await createTokenFixture(t, 'tok_bar_call');
    const logs: Array<Record<string, unknown>> = [];
    const collect = (obj: Record<string, unknown>) => logs.push(obj);
    const sockets: FakeClientSocket[] = [];
    const link = createNodeLink({
      nodeId: 'pc-main',
      primaryUrl: 'https://hub.example.test',
      tokenPath,
      reconnectMs: 1_000,
      log: { info: collect, warn: collect, error: collect },
      connectSocket: (url, init) => {
        const sock = new FakeClientSocket(url, init.headers);
        sockets.push(sock);
        return sock;
      },
    });
    t.after(() => link.stop());

    await assert.rejects(async () => link.barCall('demo.offline', undefined), { code: 'PRECONDITION_FAILED' });
    assert.equal(await link.start(), true);
    const ws = sockets[0];
    ws.open();

    const askSchema = z.strictObject({
      t: z.literal('bar-ask'),
      reqId: z.string(),
      path: z.string(),
      input: z.unknown().optional(),
    });
    const lastAsk = () => askSchema.parse(JSON.parse(ws.sent.at(-1) ?? '{}'));

    // Two tiles at once: neither cancels the other.
    const first = link.barCall('demo.first', { secret: 'SECRET_INPUT' });
    const firstAsk = lastAsk();
    const second = link.barCall('demo.second', undefined);
    const secondAsk = lastAsk();
    assert.deepEqual(firstAsk.input, { secret: 'SECRET_INPUT' });
    assert.notEqual(firstAsk.reqId, secondAsk.reqId);
    ws.receive({ t: 'bar-res', reqId: secondAsk.reqId, ok: true, data: 2 });
    ws.receive({ t: 'bar-res', reqId: firstAsk.reqId, ok: true, data: { secret: 'SECRET_ANSWER' } });
    assert.deepEqual(await first, { secret: 'SECRET_ANSWER' });
    assert.equal(await second, 2);

    const refused = link.barCall('demo.refused', undefined);
    ws.receive({ t: 'bar-res', reqId: lastAsk().reqId, ok: false, code: 'FORBIDDEN', message: 'Not from the bar' });
    await assert.rejects(refused, { code: 'FORBIDDEN' });

    const sentBefore = ws.sent.length;
    await assert.rejects(async () => link.barCall('demo.big', 'x'.repeat(5_000)), { code: 'PAYLOAD_TOO_LARGE' });
    assert.equal(ws.sent.length, sentBefore);

    const slow = link.barCall('demo.slow', undefined);
    const slowId = lastAsk().reqId;
    mock.timers.tick(4_000);
    await assert.rejects(slow, { code: 'TIMEOUT' });
    assert.deepEqual(JSON.parse(ws.sent.at(-1) ?? '{}'), { t: 'cancel', reqId: slowId });

    const dropped = link.barCall('demo.dropped', undefined);
    ws.drop(1006);
    await assert.rejects(dropped, { code: 'PRECONDITION_FAILED' });
    mock.timers.tick(1_000);
    assert.equal(sockets.length, 2);
    sockets[1].open();
    mock.timers.tick(4_000);
    assert.equal(
      sockets[1].sent.some((raw) => raw.includes('bar-ask')),
      false,
    );

    for (const [path, outcome] of [
      ['demo.first', 'ok'],
      ['demo.slow', 'timeout'],
    ])
      assert.ok(
        logs.some((entry) => entry.path === path && entry.outcome === outcome && typeof entry.durationMs === 'number'),
        `log for ${path}`,
      );
    assert.equal(/SECRET_|xxxx/.test(JSON.stringify(logs)), false);
  },
);
