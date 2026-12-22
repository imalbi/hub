import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { emptyConfig } from './core/config.ts';
import { defineModule, type ModuleDefinition } from './core/module.ts';
import { protectedProcedure, router } from './core/trpc.ts';
import { openDb } from './db/index.ts';
import { agentResults, jobSchedules } from './db/schema.ts';
import { publicModules } from './modules.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';

const moduleCorePath = fileURLToPath(new URL('./core/module.ts', import.meta.url));
const trpcCorePath = fileURLToPath(new URL('./core/trpc.ts', import.meta.url));

const helloFrameSchema = z.object({
  t: z.literal('hello'),
  capabilities: z.array(z.string()).optional(),
});

const openResultSchema = z.object({
  result: z.object({ data: z.object({ opened: z.string() }) }),
});

const secondaryServerConfig = {
  ...emptyConfig.server,
  role: 'secondary' as const,
  nodeId: 'pc-sec',
  primary: { url: 'http://127.0.0.1:4180', reconnectMs: 5000 },
};

type ModuleEntry = {
  name: string;
  kind: 'public' | 'private';
  status: 'on' | 'off' | 'failed';
  hasConfig: boolean;
  reason?: 'other-node' | 'primary-node';
  note?: string;
  remote?: boolean;
};

async function trpcGet<T>(app: ReturnType<typeof buildServer>, path: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url: `/trpc/${path}` });
  assert.equal(res.statusCode, 200, `${path}: ${res.body}`);
  return res.json<{ result: { data: T } }>().result.data;
}

void test('B-T1: secondary marks primary-only public and discovered non-capability modules off/primary-node', async (t) => {
  let primaryOnlyCreated = false;
  let plainClosed = false;

  const primaryMarkedModule = defineModule({
    name: 'primarymarked',
    runsOn: 'primary',
    create: () => {
      primaryOnlyCreated = true;
      return {
        router: router({ ping: protectedProcedure.query(() => 'primary') }),
      };
    },
  });

  const plainModule = defineModule({
    name: 'plainmod',
    create: () => ({
      router: router({
        ping: protectedProcedure.query(() => 'plain'),
        secret: protectedProcedure.query(() => 'secret'),
      }),
      close: () => {
        plainClosed = true;
      },
    }),
  });

  const rootsDir = mkdtempSync(join(tmpdir(), 'hub-sec-b1-'));
  t.after(() => rmSync(rootsDir, { recursive: true, force: true }));
  mkdirSync(join(rootsDir, 'diskplain'), { recursive: true });
  writeFileSync(
    join(rootsDir, 'diskplain', 'server.ts'),
    `import { defineModule } from ${JSON.stringify(moduleCorePath)};
import { protectedProcedure, router } from ${JSON.stringify(trpcCorePath)};
export default defineModule({
  name: 'diskplain',
  create() {
    return {
      router: router({ ping: protectedProcedure.query(() => 'disk') }),
    };
  },
});
`,
  );

  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [primaryMarkedModule, plainModule] },
    config: { ...emptyConfig, server: secondaryServerConfig, theme: {} },
    moduleRoots: [rootsDir],
  });
  t.after(() => app.close());

  const listed = await trpcGet<ModuleEntry[]>(app, 'settings.modules');
  const enabled = await trpcGet<string[]>(app, 'modules.enabled');

  assert.equal(primaryOnlyCreated, false);
  assert.equal(plainClosed, true, 'non-capability built-in module is closed immediately when trimmed away');

  for (const name of ['notes', 'calendar', 'pomodoro', 'layout', 'primarymarked', 'plainmod', 'diskplain']) {
    const entry = listed.find((item) => item.name === name);
    assert.equal(entry?.status, 'off', name);
    assert.equal(entry?.reason, 'primary-node', name);
    assert.equal(enabled.includes(name), false, name);
  }

  for (const path of [
    'notes.list',
    'calendar.events',
    'layout.get',
    'primarymarked.ping',
    'plainmod.ping',
    'plainmod.secret',
    'diskplain.ping',
  ]) {
    const res = await app.inject({ method: 'GET', url: `/trpc/${path}` });
    assert.equal(res.statusCode, 404, path);
  }
});

void test('B-T2: secondary trims hybrid module to capability actions only with inert deps and preserves hello capability', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-sec-b2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations');
  mkdirSync(migrationsDir, { recursive: true });
  writeFileSync(
    join(migrationsDir, '0000_init.sql'),
    'CREATE TABLE IF NOT EXISTS local_items (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL);\n',
  );

  let observedCapsCount = -1;
  let observedOnCapability: unknown = 'unset';
  let observedDesktopNotify: unknown = 'unset';
  let observedInboxResult: unknown = 'unset';
  let closedCalled = false;

  const hybridModule = defineModule({
    name: 'hybrid',
    migrations: migrationsDir,
    create: ({ seedSchedule, inbox, capabilities, onCapability, desktopNotify, log, fetch, run, db }) => {
      seedSchedule('hybrid.tick', { kind: 'every', minutes: 15 });
      observedInboxResult = inbox.write({ title: 'Should not persist', summary: 'inert inbox' });
      observedCapsCount = capabilities.list().length;
      observedOnCapability = onCapability;
      observedDesktopNotify = desktopNotify;
      assert.ok(db, 'hybrid module still receives own database on secondary');
      assert.equal(typeof log.info, 'function');
      assert.equal(typeof fetch, 'function');
      return {
        router: router({
          privateQuery: protectedProcedure.query(() => 'private-data'),
          desktop: router({
            openItem: protectedProcedure
              .meta({ runsOn: 'capability:desktop' })
              .input(z.object({ label: z.string() }))
              .mutation(async ({ input }) => {
                await run('xdg-open', [`/tmp/${input.label}`]);
                return { opened: input.label };
              }),
          }),
        }),
        close: () => {
          closedCalled = true;
        },
      };
    },
  });

  const secDbPath = join(dir, 'secondary.db');
  const app = buildServer({
    dbPath: secDbPath,
    deps: { run: createFakeDesktop(), testModules: [hybridModule] },
    config: { ...emptyConfig, server: secondaryServerConfig, theme: {} },
  });
  await app.ready();

  assert.equal(observedCapsCount, 0);
  assert.equal(observedOnCapability, undefined);
  assert.equal(typeof observedDesktopNotify, 'function');
  assert.equal(observedInboxResult, null);

  const coreDb = openDb(secDbPath);
  t.after(() => coreDb.$client.close());
  assert.equal(coreDb.select().from(jobSchedules).all().length, 0);
  assert.equal(coreDb.select().from(agentResults).all().length, 0);

  const listed = await trpcGet<ModuleEntry[]>(app, 'settings.modules');
  const entry = listed.find((item) => item.name === 'hybrid');
  assert.equal(entry?.status, 'off');
  assert.equal(entry?.reason, 'primary-node');

  const privRes = await app.inject({ method: 'GET', url: '/trpc/hybrid.privateQuery' });
  assert.equal(privRes.statusCode, 404);

  const capRes = await app.inject({
    method: 'POST',
    url: '/trpc/hybrid.desktop.openItem',
    headers: { 'content-type': 'application/json' },
    payload: { label: 'cv-folder' },
  });
  assert.equal(capRes.statusCode, 200, capRes.body);
  assert.deepEqual(openResultSchema.parse(capRes.json()).result.data, { opened: 'cv-folder' });

  await app.close();
  assert.equal(closedCalled, true);

  // Verify hello advertisement and primary -> secondary remote dispatch for a trimmed capability-only hybrid module.
  const fxHybridModule: ModuleDefinition = {
    name: 'hybridcap',
    create: ({ run }) => ({
      router: router({
        localOnly: protectedProcedure.query(() => 'from-primary-db'),
        desktop: router({
          openItem: protectedProcedure
            .meta({ runsOn: 'capability:customcap' })
            .input(z.object({ label: z.string() }))
            .mutation(async ({ input }) => {
              await run('xdg-open', [`/tmp/${input.label}`]);
              return { openedOn: 'secondary', label: input.label };
            }),
        }),
      }),
    }),
  };

  const fx = await startNodePairFixture(t, {
    testModules: [fxHybridModule],
    captureFrames: true,
  });

  const helloFrames = fx.capturedFrames.flatMap((item) => {
    if (item.direction !== 'secondary->primary') return [];
    const parsed = helloFrameSchema.safeParse(item.frame);
    return parsed.success ? [parsed.data] : [];
  });
  assert.ok(helloFrames.length >= 1, 'expected hello frame from secondary');
  const helloCapabilities = helloFrames[0]?.capabilities ?? [];
  assert.ok(
    helloCapabilities.includes('customcap'),
    `expected customcap in hello: ${JSON.stringify(helloCapabilities)}`,
  );

  const localRes = await fx.primaryCall('GET', 'hybridcap.localOnly');
  assert.equal(localRes.ok, true);

  const remoteRes = await fx.primaryCall('POST', 'hybridcap.desktop.openItem', { label: 'offerte' });
  assert.equal(remoteRes.ok, true, JSON.stringify(remoteRes));
  assert.ok(
    fx.secondaryRunCalls.some(({ cmd, args }) => cmd === 'xdg-open' && args[0] === '/tmp/offerte'),
    'expected secondary run call from trimmed capability procedure',
  );
});

void test('B-T3: secondary keeps runsOn:any (theme, health) and capability-bound modules on', async (t) => {
  const customCapMod = defineModule({
    name: 'custompc',
    runsOn: 'capability:desktop',
    create: () => ({
      router: router({
        ping: protectedProcedure.query(() => 'pc-ok'),
      }),
    }),
  });

  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [customCapMod] },
    config: { ...emptyConfig, server: secondaryServerConfig, theme: {} },
  });
  t.after(() => app.close());

  const listed = await trpcGet<ModuleEntry[]>(app, 'settings.modules');
  const enabled = await trpcGet<string[]>(app, 'modules.enabled');

  for (const name of ['theme', 'health', 'audio', 'media', 'system', 'wake', 'custompc']) {
    const entry = listed.find((item) => item.name === name);
    assert.equal(entry?.status, 'on', name);
    assert.equal(entry?.reason, undefined, name);
    assert.equal(enabled.includes(name), true, name);
  }

  const pingRes = await app.inject({ method: 'GET', url: '/trpc/custompc.ping' });
  assert.equal(pingRes.statusCode, 200);
});

void test('B-T4 & B-T6: secondary skips scheduler.start() even with overdue schedules, while primary still runs it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-sec-b4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secDbPath = join(dir, 'sec.db');
  const priDbPath = join(dir, 'pri.db');
  const stdDbPath = join(dir, 'std.db');
  const initialNow = Date.UTC(2026, 6, 1, 10, 0, 0);

  for (const dbFile of [secDbPath, priDbPath, stdDbPath]) {
    const seeded = openDb(dbFile);
    seeded
      .insert(jobSchedules)
      .values({
        id: 'overdue-1',
        action: 'probeany.tick',
        kind: 'every',
        time: null,
        weekdays: null,
        everyMinutes: 15,
        enabled: true,
        lastRunAt: new Date(initialNow - 20 * 60_000),
        lastOutcome: null,
        lastMessage: null,
      })
      .run();
    seeded.$client.close();
  }

  let secondaryTicks = 0;
  let primaryTicks = 0;
  let standaloneTicks = 0;
  const makeProbeModule = (onTick: () => void) =>
    defineModule({
      name: 'probeany',
      runsOn: 'any',
      create: () => ({
        router: router({
          tick: protectedProcedure.mutation(({ ctx }) => {
            assert.equal(ctx.scheduled, true, 'an action can tell a scheduled run from a press');
            onTick();
            return { ok: true };
          }),
        }),
      }),
    });

  const secApp = buildServer({
    dbPath: secDbPath,
    deps: {
      run: createFakeDesktop(),
      testModules: [
        makeProbeModule(() => {
          secondaryTicks += 1;
        }),
      ],
    },
    config: { ...emptyConfig, server: secondaryServerConfig, theme: {} },
  });
  t.after(() => secApp.close());

  const priApp = buildServer({
    dbPath: priDbPath,
    deps: {
      run: createFakeDesktop(),
      testModules: [
        makeProbeModule(() => {
          primaryTicks += 1;
        }),
      ],
    },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' }, theme: {} },
  });
  t.after(() => priApp.close());

  const stdApp = buildServer({
    dbPath: stdDbPath,
    deps: {
      run: createFakeDesktop(),
      testModules: [
        makeProbeModule(() => {
          standaloneTicks += 1;
        }),
      ],
    },
    config: { ...emptyConfig, theme: {} },
  });
  t.after(() => stdApp.close());

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: initialNow });
  t.after(() => t.mock.timers.reset());

  await secApp.ready();
  await priApp.ready();
  await stdApp.ready();

  // Advance past STARTUP_GRACE_MS (30s) and flush microtasks with setImmediate (safe under mocked setTimeout).
  t.mock.timers.tick(35_000);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  assert.equal(secondaryTicks, 0, 'secondary must never fire scheduled jobs');
  assert.equal(standaloneTicks, 1, 'standalone runs the same stored row');
  assert.equal(primaryTicks, 1, 'primary still runs overdue scheduled jobs after grace period');
});

void test('B-T5 & B-T6: standalone and primary behavior remain unchanged for all public modules and hybrid modules', async (t) => {
  const hybridMod = defineModule({
    name: 'hybrid',
    create: () => ({
      router: router({
        localAction: protectedProcedure.query(() => 'ok'),
        capAction: protectedProcedure.meta({ runsOn: 'capability:desktop' }).mutation(() => 'cap-ok'),
      }),
    }),
  });

  const standaloneApp = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [hybridMod] },
    config: emptyConfig,
  });
  t.after(() => standaloneApp.close());

  const standaloneListed = await trpcGet<ModuleEntry[]>(standaloneApp, 'settings.modules');
  for (const mod of publicModules) {
    assert.equal(standaloneListed.find((item) => item.name === mod.name)?.status, 'on', mod.name);
  }
  assert.equal(standaloneListed.find((item) => item.name === 'hybrid')?.status, 'on');

  const primaryApp = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [hybridMod] },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' }, theme: {} },
  });
  t.after(() => primaryApp.close());

  const primaryListed = await trpcGet<ModuleEntry[]>(primaryApp, 'settings.modules');
  for (const name of ['notes', 'calendar', 'pomodoro', 'theme', 'health', 'devices', 'hybrid']) {
    assert.equal(primaryListed.find((item) => item.name === name)?.status, 'on', name);
  }
  for (const name of ['audio', 'media', 'system']) {
    const entry = primaryListed.find((item) => item.name === name);
    assert.equal(entry?.status, 'off', name);
    assert.equal(entry?.reason, 'other-node', name);
  }
});

// Plan 246: modules without runsOn are probed through inertSecondaryDeps; they must still see nodeRole, or the
// Calendario's Brief timer and secretary (guarded by nodeRole !== 'secondary') would run on the replica too.
void test('a module probed on a secondary receives nodeRole secondary', async (t) => {
  let seenRole: string | undefined = 'unset';
  const probe = defineModule({
    name: 'roleprobe',
    create: (deps) => {
      seenRole = deps.nodeRole;
      return { router: router({ ping: protectedProcedure.query(() => 'probe') }) };
    },
  });
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [probe] },
    config: { ...emptyConfig, server: secondaryServerConfig, theme: {} },
  });
  t.after(() => app.close());
  await trpcGet<ModuleEntry[]>(app, 'settings.modules');
  assert.equal(seenRole, 'secondary');
});
