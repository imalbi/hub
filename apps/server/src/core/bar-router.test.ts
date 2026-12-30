/* oxlint-disable no-underscore-dangle -- tRPC exposes procedures and metadata through _def. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { WebSocket as NodeWebSocket } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { TRPCError } from '@trpc/server';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { openDb } from '../db/index.ts';
import { publicModules } from '../modules.ts';
import { createAppRouter } from '../router.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { startNodePairFixture } from '../testing/node-pair-fixture.ts';
import { createDeviceSockets, createNodeSockets } from './auth.ts';
import { createCapabilityRegistry } from './capabilities.ts';
import { coreConfigSchema } from './config-schema.ts';
import { emptyConfig } from './config.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createFocusHistory } from './focus-history.ts';
import { createJobRunner } from './jobs.ts';
import { defineModule, noopInbox, noopSeedSchedule, noopTrackJob } from './module.ts';
import { readNodeTokenFile } from './node-token-file.ts';
import { protectedProcedure, router } from './trpc.ts';

process.env.NODE_ENV = 'test';

/** A module with its own counters, so each test reads only what it caused. */
function makeBarDemo() {
  const calls = { bump: 0, hang: 0 };
  let release = () => {};
  const hung = new Promise<void>((resolve) => (release = resolve));
  const meta = { label: 'Prova', description: 'Test action', fromBar: true };
  const module = defineModule({
    name: 'bardemo',
    create: () => ({
      router: router({
        echo: protectedProcedure
          .meta(meta)
          .input(z.object({ word: z.string().min(1) }))
          .query(({ input }) => ({ word: input.word })),
        bump: protectedProcedure.meta(meta).mutation(() => ++calls.bump),
        hang: protectedProcedure.meta(meta).mutation(async () => {
          calls.hang++;
          await hung;
        }),
        big: protectedProcedure.meta(meta).query(() => 'x'.repeat(5_000)),
        clash: protectedProcedure.meta(meta).mutation(() => {
          throw new TRPCError({ code: 'CONFLICT', message: 'Already running' });
        }),
        plain: protectedProcedure
          .meta({ label: 'Senza barra', description: 'Not from the bar' })
          .mutation(() => ++calls.bump),
      }),
    }),
  });
  return { module, calls, release };
}

const phaseSchema = z.object({ phase: z.string() });

const phaseAnswerSchema = z.object({ online: z.literal(true), data: phaseSchema });
const phaseOf = (answer: unknown) => phaseAnswerSchema.parse(answer).data.phase;

async function startStandalone(t: TestContext, role: 'standalone' | 'primary' = 'standalone') {
  const demo = makeBarDemo();
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [demo.module] },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role }, mcp: { ...emptyConfig.mcp, enabled: true } },
  });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const call = (input: object, options: { remoteAddress?: string; token?: string } = {}) =>
    app.inject({
      method: 'POST',
      url: '/trpc/bar.run',
      headers: {
        'content-type': 'application/json',
        ...(options.token && { authorization: `Bearer ${options.token}` }),
      },
      ...(options.remoteAddress && { remoteAddress: options.remoteAddress }),
      payload: input,
    });
  return { app, call, demo };
}

const okEnvelope = z.object({ result: z.object({ data: z.unknown() }) });
const errorEnvelope = z.object({ error: z.object({ data: z.object({ code: z.string() }) }) });

for (const role of ['standalone', 'primary'] as const)
  void test(
    `A4: on a ${role} Hub bar.run runs a fromBar action here, with that action's own input schema`,
    { timeout: 10_000 },
    async (t) => {
      const { call, demo } = await startStandalone(t, role);
      const data = async (input: object) => {
        const res = await call(input);
        assert.equal(res.statusCode, 200, res.body);
        return okEnvelope.parse(res.json()).result.data;
      };
      const code = async (input: object) => errorEnvelope.parse((await call(input)).json()).error.data.code;

      assert.deepEqual(await data({ path: 'bardemo.echo', input: { word: 'ciao' } }), {
        online: true,
        data: { word: 'ciao' },
      });
      assert.deepEqual(await data({ path: 'bardemo.bump' }), { online: true, data: 1 });
      assert.equal(phaseOf(await data({ path: 'pomodoro.state' })), 'idle');
      await data({ path: 'pomodoro.start' });
      assert.equal(phaseOf(await data({ path: 'pomodoro.state' })), 'focus');

      assert.equal(await code({ path: 'bardemo.echo', input: { word: '' } }), 'BAD_REQUEST');
      assert.equal(await code({ path: 'bardemo.echo' }), 'BAD_REQUEST');
      assert.equal(await code({ path: 'bardemo.bump', confirmed: true }), 'BAD_REQUEST');
      assert.equal(await code({ path: 'bardemo.clash' }), 'CONFLICT');
      for (const path of ['bardemo.plain', 'bardemo.nothing', 'pomodoro.skip', 'pomodoro.onState', 'bar.run'])
        assert.equal(await code({ path }), 'FORBIDDEN', path);
      assert.equal(demo.calls.bump, 1);
    },
  );

void test(
  'A3: bar.run refuses paired devices, agents and MCP, and is not in the registry',
  { timeout: 10_000 },
  async (t) => {
    const { app, call, demo } = await startStandalone(t);
    const post = async (url: string, payload: object, remoteAddress?: string) => {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload,
        ...(remoteAddress && { remoteAddress }),
      });
      assert.equal(res.statusCode, 200, res.body);
      return okEnvelope.parse(res.json()).result.data;
    };

    // Control: the PC itself is answered.
    assert.equal((await call({ path: 'bardemo.bump' })).statusCode, 200);

    for (const scope of ['deck', 'owner-desk']) {
      const { code } = z.object({ code: z.string() }).parse(await post('/trpc/pairing.createCode', { scope }));
      const { token } = z
        .object({ token: z.string() })
        .parse(await post('/trpc/pairing.redeem', { code, deviceName: `Prova ${scope}` }, '192.0.2.2'));
      const res = await call({ path: 'bardemo.bump' }, { token, remoteAddress: '192.0.2.2' });
      assert.equal(res.statusCode, 403, scope);
    }

    const { token } = z
      .object({ token: z.string() })
      .parse(await post('/trpc/agents.create', { name: 'Agente di prova' }));
    const agentOnTrpc = await call({ path: 'bardemo.bump' }, { token, remoteAddress: '192.0.2.3' });
    assert.equal(agentOnTrpc.statusCode, 401);

    const registry = await app.inject('/trpc/registry.list');
    const actions = z.array(z.object({ path: z.string() })).parse(okEnvelope.parse(registry.json()).result.data);
    assert.equal(
      actions.some((action) => action.path.startsWith('bar.')),
      false,
    );

    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const mcp = new Client({ name: 'test-client', version: '1.0.0' });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    try {
      const { tools } = await mcp.listTools();
      assert.equal(
        tools.some((tool) => tool.name === 'bar_run' || tool.name === 'bar.run'),
        false,
      );
      for (const name of ['bar_run', 'bar.run'])
        assert.equal((await mcp.callTool({ name, arguments: { path: 'bardemo.bump' } })).isError, true, name);
    } finally {
      await mcp.close();
    }
    assert.equal(demo.calls.bump, 1);
  },
);

async function makeAppRouter(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-bar-router-'));
  const db = openDb(':memory:');
  const demo = makeBarDemo();
  const closers: Array<() => unknown> = [];
  const noop = () => {};
  const log = {
    level: 'warn',
    info: noop,
    debug: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    trace: noop,
    silent: noop,
    child: () => log,
  };
  const config = coreConfigSchema.parse(emptyConfig);
  const app = createAppRouter(
    [...publicModules, demo.module],
    {
      db,
      run: createFakeDesktop(),
      fetch: () => Promise.reject(new Error('No network in tests')),
      log,
      zones: new Set(),
      focusHistory: createFocusHistory(db),
      capabilities: createCapabilityRegistry(),
      trackJob: noopTrackJob,
      seedSchedule: noopSeedSchedule,
      inbox: noopInbox,
      desktopNotify: () => false,
    },
    config,
    (close) => closers.push(close),
    {},
    { dbPath: join(dir, 'hub.db') },
  );
  t.after(async () => {
    for (const close of closers.toReversed()) await close();
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ctx = {
    db,
    run: createFakeDesktop(),
    jobs: createJobRunner(db, streamSpawn, 1),
    config,
    files: createFiles(),
    remoteAddress: '127.0.0.1',
    sockets: createDeviceSockets(),
    nodeSockets: createNodeSockets(),
    restart: () => false,
    client: { kind: 'loopback' } as const, // keeps the discriminant literal for createCaller
  };
  return { app, ctx, demo };
}

void test('A3: an agent request is refused by bar.run even from the PC', { timeout: 10_000 }, async (t) => {
  const { app, ctx, demo } = await makeAppRouter(t);
  await app.createCaller(ctx).bar.run({ path: 'bardemo.bump' });
  await assert.rejects(async () => app.createCaller({ ...ctx, agentRequest: true }).bar.run({ path: 'bardemo.bump' }), {
    code: 'FORBIDDEN',
  });
  assert.equal(demo.calls.bump, 1);
});

void test(
  'A3: only the five Pomodoro actions are fromBar in the public core, never with danger, job, pageOnly or deviceForbidden',
  { timeout: 10_000 },
  async (t) => {
    const { app } = await makeAppRouter(t);
    const metaSchema = z.object({
      fromBar: z.boolean().optional(),
      danger: z.boolean().optional(),
      job: z.boolean().optional(),
      pageOnly: z.boolean().optional(),
      deviceForbidden: z.boolean().optional(),
    });
    const fromBar = Object.entries<unknown>(app._def.procedures).flatMap(([path, procedure]) => {
      const def: unknown = Reflect.get(Object(procedure), '_def');
      const meta = metaSchema.safeParse(Reflect.get(Object(def), 'meta') ?? {});
      assert.ok(meta.success, path);
      return meta.data.fromBar ? [{ path, ...meta.data }] : [];
    });
    for (const { path, danger, job, pageOnly, deviceForbidden } of fromBar)
      assert.ok(!danger && !job && !pageOnly && !deviceForbidden, path);
    assert.deepEqual(
      fromBar
        .map((action) => action.path)
        .filter((path) => !path.startsWith('bardemo.'))
        .toSorted(),
      ['pomodoro.pause', 'pomodoro.resume', 'pomodoro.start', 'pomodoro.state', 'pomodoro.stop'],
    );
  },
);

const barAsks = (frames: ReadonlyArray<{ frame: unknown }>) =>
  frames.filter(({ frame }) => Reflect.get(Object(frame), 't') === 'bar-ask');

void test(
  'A2: secondary bar.run asks the primary and gets its answer, and offline is an error',
  { timeout: 15_000 },
  async (t) => {
    const demo = makeBarDemo();
    const fx = await startNodePairFixture(t, { testModules: [demo.module], captureFrames: true });
    const ask = (input: object) => fx.secondaryCall('POST', 'bar.run', input);

    assert.deepEqual(await ask({ path: 'bardemo.echo', input: { word: 'ciao' } }), {
      ok: true,
      status: 200,
      data: { online: true, data: { word: 'ciao' } },
    });
    const started = await ask({ path: 'pomodoro.start' });
    assert.ok(started.ok);
    const onPrimary = await fx.primaryCall('GET', 'pomodoro.state');
    assert.ok(onPrimary.ok);
    assert.equal(phaseSchema.parse(onPrimary.data).phase, 'focus');

    for (const [input, code] of [
      [{ path: 'bardemo.plain' }, 'FORBIDDEN'],
      [{ path: 'bardemo.nothing' }, 'FORBIDDEN'],
      [{ path: 'bardemo.echo', input: { word: '' } }, 'BAD_REQUEST'],
      [{ path: 'bardemo.clash' }, 'CONFLICT'],
      [{ path: 'bardemo.big' }, 'PAYLOAD_TOO_LARGE'],
    ] as const) {
      const res = await ask(input);
      assert.ok(!res.ok, input.path);
      assert.equal(res.code, code, input.path);
    }
    const sent = barAsks(fx.capturedFrames).length;
    const tooBig = await ask({ path: 'bardemo.echo', input: { word: 'x'.repeat(5_000) } });
    assert.ok(!tooBig.ok);
    assert.equal(tooBig.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(barAsks(fx.capturedFrames).length, sent);

    await fx.stopPrimary();
    const offline = await ask({ path: 'pomodoro.state' });
    assert.ok(!offline.ok);
    assert.equal(offline.code, 'SERVICE_UNAVAILABLE');
    assert.equal(demo.calls.bump, 0);
  },
);

void test(
  'A2: a mutation that times out is an error, reaches the primary once and is not sent again',
  { timeout: 20_000 },
  async (t) => {
    const demo = makeBarDemo();
    const fx = await startNodePairFixture(t, { testModules: [demo.module], captureFrames: true });
    try {
      const res = await fx.secondaryCall('POST', 'bar.run', { path: 'bardemo.hang' });
      assert.ok(!res.ok);
      assert.equal(res.code, 'TIMEOUT');
      await sleep(200);
      assert.equal(demo.calls.hang, 1);
      assert.equal(barAsks(fx.capturedFrames).length, 1);
    } finally {
      demo.release();
    }
  },
);

/** Speaks as the paired PC itself, so no check of the PC's Hub stands before the primary's. */
async function speakToPrimary(port: number, token: string, hello: object, frame: object) {
  const socket = new NodeWebSocket(`ws://127.0.0.1:${port}/node/ws`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  try {
    return await new Promise<{ closed: number } | { answer: unknown }>((resolve, reject) => {
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify(hello));
        socket.send(JSON.stringify(frame));
      });
      socket.addEventListener('message', (event) => {
        const answer: unknown = JSON.parse(String(event.data));
        if (Reflect.get(Object(answer), 't') === 'bar-res') resolve({ answer });
      });
      socket.addEventListener('close', (event) => resolve({ closed: event.code }));
      socket.addEventListener('error', () => reject(new Error('Node socket failed')));
    });
  } finally {
    socket.close();
  }
}

void test(
  'A1: the primary itself refuses a path without fromBar, an unknown one, an extra field and an input over 4 KiB',
  { timeout: 15_000 },
  async (t) => {
    const demo = makeBarDemo();
    const fx = await startNodePairFixture(t, { testModules: [demo.module], captureFrames: true });
    const hello = fx.capturedFrames.map(({ frame }) => Object(frame)).find((frame) => frame.t === 'hello');
    assert.ok(hello);
    const read = await readNodeTokenFile(join(fx.dir, 'node.token'));
    assert.ok(read.ok);
    await fx.stopSecondary();
    await fx.waitForPeerOnline(false);
    const address = fx.primary.server.address();
    assert.ok(address && typeof address === 'object');
    const speak = (frame: object) =>
      speakToPrimary(
        address.port,
        read.token,
        { ...hello, nowMs: Date.now() },
        { t: 'bar-ask', reqId: 'raw-1', ...frame },
      );

    // Control: the same connection is served for a fromBar path.
    assert.deepEqual(await speak({ path: 'bardemo.bump' }), {
      answer: { t: 'bar-res', reqId: 'raw-1', ok: true, data: 1 },
    });
    for (const path of ['bardemo.plain', 'bardemo.nothing', 'pomodoro.skip', 'pomodoro.onState', 'settings.core']) {
      const result = await speak({ path });
      assert.ok('answer' in result, path);
      assert.equal(Reflect.get(Object(result.answer), 'code'), 'FORBIDDEN', path);
    }
    assert.deepEqual(await speak({ path: 'bardemo.bump', confirmed: true }), { closed: 4400 });
    assert.deepEqual(await speak({ path: 'bardemo.bump', input: 'x'.repeat(5_000) }), { closed: 4400 });
    assert.equal(demo.calls.bump, 1);
  },
);
