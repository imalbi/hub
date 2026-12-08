import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { z } from 'zod';
import { hashToken } from './core/auth.ts';
import { emptyConfig, type Config } from './core/config.ts';
import { defineModule } from './core/module.ts';
import { writeNodeTokenFile } from './core/node-token-file.ts';
import { jobProcedure, ownerProcedure, protectedProcedure, router } from './core/trpc.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';

const resFrameSchema = z.object({
  t: z.literal('res'),
  reqId: z.string(),
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string().optional(),
});

const subEndFrameSchema = z.object({
  t: z.literal('sub-end'),
  subId: z.string(),
  code: z.string().optional(),
  message: z.string().optional(),
});

void test('B10: powerOff/reboot stay FORBIDDEN, suspend honors secondary allowDanger (not primary), and pageOnly/job test actions are FORBIDDEN', async (t) => {
  const policyTestModule = defineModule({
    name: 'policytest',
    runsOn: 'capability:desktop',
    create: () => ({
      router: router({
        pageOnlyAct: protectedProcedure
          .meta({ label: 'Solo pagina', description: 'Page-only action', pageOnly: true })
          .mutation(() => ({ ok: true })),
        jobAct: jobProcedure
          .meta({ label: 'Job remoto', description: 'Job action', job: true })
          .mutation(({ ctx }) => ctx.startJob('echo', ['hi'])),
        safeAct: protectedProcedure
          .meta({ label: 'Azione sicura', description: 'Safe remote capability action' })
          .mutation(() => ({ ok: true })),
      }),
    }),
  });

  // First pair: primary config tries to loosen remotePolicy, secondary keeps default allowDanger: false.
  const fxLocked = await startNodePairFixture(t, {
    testModules: [policyTestModule],
    primaryRemotePolicy: { allowDanger: true, denyActions: [] },
    secondaryRemotePolicy: { allowDanger: false, denyActions: ['system.powerOff', 'system.reboot'] },
  });

  const suspendLocked = await fxLocked.primaryCall('POST', 'system.suspend', { confirmed: true });
  assert.equal(suspendLocked.ok, false);
  assert.equal(suspendLocked.code, 'FORBIDDEN');
  assert.equal(
    fxLocked.secondaryRunCalls.filter(({ cmd, args }) => cmd === 'systemctl' && args[0] === 'suspend').length,
    0,
  );

  const pageOnlyRes = await fxLocked.primaryCall('POST', 'policytest.pageOnlyAct', {});
  assert.equal(pageOnlyRes.ok, false);
  assert.equal(pageOnlyRes.code, 'FORBIDDEN');

  const jobRes = await fxLocked.primaryCall('POST', 'policytest.jobAct', {});
  assert.equal(jobRes.ok, false);
  assert.equal(jobRes.code, 'FORBIDDEN');

  const safeRes = await fxLocked.primaryCall('POST', 'policytest.safeAct', {});
  assert.equal(safeRes.ok, true);

  // Second pair: secondary sets allowDanger: true -> suspend runs, while powerOff & reboot stay FORBIDDEN even confirmed.
  const fxDanger = await startNodePairFixture(t, {
    secondaryRemotePolicy: { allowDanger: true, denyActions: ['system.powerOff', 'system.reboot'] },
  });

  const suspendAllowed = await fxDanger.primaryCall('POST', 'system.suspend', { confirmed: true });
  assert.equal(suspendAllowed.ok, true);
  assert.equal(
    fxDanger.secondaryRunCalls.filter(({ cmd, args }) => cmd === 'systemctl' && args[0] === 'suspend').length,
    1,
  );

  const powerOffRes = await fxDanger.primaryCall('POST', 'system.powerOff', { confirmed: true });
  assert.equal(powerOffRes.ok, false);
  assert.equal(powerOffRes.code, 'FORBIDDEN');

  const rebootRes = await fxDanger.primaryCall('POST', 'system.reboot', { confirmed: true });
  assert.equal(rebootRes.ok, false);
  assert.equal(rebootRes.code, 'FORBIDDEN');

  assert.equal(
    fxDanger.secondaryRunCalls.filter(
      ({ cmd, args }) => cmd === 'systemctl' && (args[0] === 'poweroff' || args[0] === 'reboot'),
    ).length,
    0,
  );
});

void test('B10: raw req and sub-start frames for hard-denied modules, non-capability notes.add, and allowModules: [settings] answer FORBIDDEN on real secondary', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-policy-raw-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenPath = join(dir, 'node.token');
  await writeNodeTokenFile(tokenPath, 'tok_raw_policy_check_12345');

  const fakePrimary = fastify({ logger: false });
  fakePrimary.register(fastifyWebsocket);

  let peerSocket: { send(data: string): void } | undefined;
  let signalConnected: (() => void) | undefined;
  const connected = new Promise<void>((resolve) => {
    signalConnected = resolve;
  });
  const pendingRes = new Map<string, (frame: z.infer<typeof resFrameSchema>) => void>();
  const pendingSubEnd = new Map<string, (frame: z.infer<typeof subEndFrameSchema>) => void>();

  fakePrimary.register(async (scope) => {
    scope.get('/node/ws', { websocket: true }, (socket) => {
      peerSocket = socket;
      socket.on('message', (raw: unknown) => {
        const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
        const frame: unknown = JSON.parse(text);
        const resParsed = resFrameSchema.safeParse(frame);
        if (resParsed.success) {
          pendingRes.get(resParsed.data.reqId)?.(resParsed.data);
          pendingRes.delete(resParsed.data.reqId);
          return;
        }
        const subEndParsed = subEndFrameSchema.safeParse(frame);
        if (subEndParsed.success) {
          pendingSubEnd.get(subEndParsed.data.subId)?.(subEndParsed.data);
          pendingSubEnd.delete(subEndParsed.data.subId);
          return;
        }
        if (z.object({ t: z.literal('hello') }).safeParse(frame).success) {
          signalConnected?.();
        }
      });
    });
  });

  await fakePrimary.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => fakePrimary.close());
  const address = fakePrimary.server.address();
  assert.ok(address && typeof address === 'object');

  const secondaryConfig: Config = {
    ...emptyConfig,
    server: {
      ...emptyConfig.server,
      role: 'secondary',
      nodeId: 'pc-policy',
      primary: { url: `http://127.0.0.1:${address.port}`, tokenFile: tokenPath, reconnectMs: 1000 },
      remotePolicy: {
        allowDanger: true,
        denyActions: ['system.powerOff', 'system.reboot'],
        allowModules: ['settings'],
      },
    },
  };

  const secondary = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), buildId: 'test-build', probeLocalLlm: async () => false },
    config: secondaryConfig,
  });
  t.after(() => secondary.close());
  await secondary.listen({ host: '127.0.0.1', port: 0 });
  await connected;

  function sendRawReq(reqId: string, path: string, kind: 'query' | 'mutation' = 'mutation') {
    assert.ok(peerSocket);
    const response = new Promise<z.infer<typeof resFrameSchema>>((resolve) => {
      pendingRes.set(reqId, resolve);
    });
    peerSocket.send(
      JSON.stringify({
        t: 'req',
        reqId,
        path,
        kind,
        input: { text: 'ciao', confirmed: true, module: 'audio' },
        caller: { kind: 'owner' },
        timeoutMs: 4000,
      }),
    );
    return response;
  }

  function sendRawSub(subId: string, path: string) {
    assert.ok(peerSocket);
    const ended = new Promise<z.infer<typeof subEndFrameSchema>>((resolve) => {
      pendingSubEnd.set(subId, resolve);
    });
    peerSocket.send(JSON.stringify({ t: 'sub-start', subId, path }));
    return ended;
  }

  const deniedPaths: Array<[string, 'query' | 'mutation']> = [
    ['settings.save', 'mutation'],
    ['catalog.sync', 'mutation'],
    ['devices.list', 'query'],
    ['pairing.createCode', 'mutation'],
    ['agents.create', 'mutation'],
    ['agents.nonexistent', 'query'],
    ['extraction.preview', 'mutation'],
    ['extraction.nonexistent', 'query'],
    ['notes.add', 'mutation'],
    // allowModules: ['settings'] still denies settings above AND narrows out audio below.
    ['audio.state', 'query'],
  ];

  for (const [idx, [path, kind]] of deniedPaths.entries()) {
    const res = await sendRawReq(`req-${idx}`, path, kind);
    assert.equal(res.ok, false, `${path} should be denied`);
    assert.equal(res.code, 'FORBIDDEN', `${path} should return FORBIDDEN`);
  }

  const subEnd = await sendRawSub('sub-denied', 'settings.onChange');
  assert.equal(subEnd.code, 'FORBIDDEN');
  assert.equal(hashToken('unused').length, 64);
});

void test('B1: secondary exposes only capability:* actions of a primary-placed module to the primary link and keeps deck FORBIDDEN', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-b1-secondary-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenPath = join(dir, 'node.token');
  await writeNodeTokenFile(tokenPath, 'tok_b1_secondary_link_12345');

  const helloSchema = z.object({
    t: z.literal('hello'),
    capabilities: z.array(z.string()),
  });
  let peerSocket: { send(data: string): void } | undefined;
  let helloCapabilities: string[] = [];
  let signalConnected: (() => void) | undefined;
  const connected = new Promise<void>((resolve) => {
    signalConnected = resolve;
  });
  const pendingRes = new Map<string, (frame: z.infer<typeof resFrameSchema>) => void>();

  const fakePrimary = fastify({ logger: false });
  fakePrimary.register(fastifyWebsocket);
  fakePrimary.register(async (scope) => {
    scope.get('/node/ws', { websocket: true }, (socket) => {
      peerSocket = socket;
      socket.on('message', (raw: unknown) => {
        const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
        const frame: unknown = JSON.parse(text);
        const resParsed = resFrameSchema.safeParse(frame);
        if (resParsed.success) {
          pendingRes.get(resParsed.data.reqId)?.(resParsed.data);
          pendingRes.delete(resParsed.data.reqId);
          return;
        }
        const helloParsed = helloSchema.safeParse(frame);
        if (helloParsed.success) {
          helloCapabilities = helloParsed.data.capabilities;
          signalConnected?.();
        }
      });
    });
  });
  await fakePrimary.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => fakePrimary.close());
  const address = fakePrimary.server.address();
  assert.ok(address && typeof address === 'object');

  const hybridModule = defineModule({
    name: 'hybrid',
    create: ({ config: _unused }) => ({
      router: router({
        localQuery: protectedProcedure
          .meta({ label: 'Locale', description: 'Non-capability query' })
          .query(() => ({ ok: true })),
        desktopAction: ownerProcedure
          .meta({ label: 'Desktop', description: 'Desktop-only action', runsOn: 'capability:desktop' })
          .mutation(() => ({ ran: true })),
      }),
    }),
  });

  const secondary = buildServer({
    dbPath: ':memory:',
    deps: {
      run: createFakeDesktop(),
      buildId: 'test-build',
      testModules: [hybridModule],
      probeLocalLlm: async () => false,
    },
    config: {
      ...emptyConfig,
      server: {
        ...emptyConfig.server,
        role: 'secondary',
        nodeId: 'pc-b1',
        primary: { url: `http://127.0.0.1:${address.port}`, tokenFile: tokenPath, reconnectMs: 1000 },
      },
    },
  });
  t.after(() => secondary.close());
  await secondary.listen({ host: '127.0.0.1', port: 0 });
  await connected;

  assert.ok(helloCapabilities.includes('desktop'));

  function sendReq(
    reqId: string,
    path: string,
    kind: 'query' | 'mutation',
    caller: { kind: 'owner' } | { kind: 'device'; scope: 'deck' },
  ) {
    assert.ok(peerSocket);
    const response = new Promise<z.infer<typeof resFrameSchema>>((resolve) => {
      pendingRes.set(reqId, resolve);
    });
    peerSocket.send(JSON.stringify({ t: 'req', reqId, path, kind, input: null, caller, timeoutMs: 4000 }));
    return response;
  }

  const localRes = await sendReq('b1-1', 'hybrid.localQuery', 'query', { kind: 'owner' });
  assert.equal(localRes.ok, false);
  assert.equal(localRes.code, 'FORBIDDEN');

  const deckRes = await sendReq('b1-2', 'hybrid.desktopAction', 'mutation', { kind: 'device', scope: 'deck' });
  assert.equal(deckRes.ok, false);
  assert.equal(deckRes.code, 'FORBIDDEN');

  const ownerRes = await sendReq('b1-3', 'hybrid.desktopAction', 'mutation', { kind: 'owner' });
  assert.equal(ownerRes.ok, true);
});
