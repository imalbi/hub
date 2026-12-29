import { createCapabilityRegistry } from './capabilities.ts';
import { createFocusHistory } from './focus-history.ts';
import { openDb } from '../db/index.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { FastifyBaseLogger } from 'fastify';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { defineModule } from './module.ts';
import { router, protectedProcedure } from './trpc.ts';
import { emptyConfig } from './config.ts';
import { buildServer } from '../server.ts';
import { discoverModules } from './discovery.ts';
import { createModuleStates } from './module-states.ts';

const noop = () => {};

void test('a failed local module still shadows its installed copy', async (t) => {
  for (const failure of ['import', 'config', 'factory']) {
    await t.test(failure, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'hub-discovery-shadow-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const local = join(dir, 'local');
      const installed = join(dir, 'installed');
      const api = JSON.stringify(new URL('./module.ts', import.meta.url).href);
      const trpc = JSON.stringify(new URL('./trpc.ts', import.meta.url).href);
      for (const root of [local, installed]) await mkdir(join(root, 'demo'), { recursive: true });
      await writeFile(
        join(local, 'demo', 'server.ts'),
        failure === 'import'
          ? `throw new Error('broken import');`
          : `import { defineModule, z } from ${api};
           export default defineModule({ name: 'demo', ${failure === 'config' ? 'config: z.object({ required: z.string() }),' : ''}
             create: () => { throw new Error('broken factory'); } });`,
      );
      await writeFile(
        join(installed, 'demo', 'server.ts'),
        `import { router, protectedProcedure } from ${trpc};
         export default { name: 'demo', create: () => ({ router: router({ state: protectedProcedure.query(() => 'installed') }) }) };`,
      );
      const app = buildServer({
        config: emptyConfig,
        dbPath: ':memory:',
        deps: { run: createFakeDesktop() },
        moduleRoots: [local, installed],
      });
      t.after(() => app.close());
      assert.equal((await app.inject('/trpc/demo.state')).statusCode, 404);
    });
  }
});

// The private root may hold its own git repository: `.git` and other dot or non-module folders are not modules, and
// trying them logged "Module skipped" at every start.
void test('folders that cannot be module names are never tried, so a git repository in the root stays silent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-discovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of ['.git', '.cache', 'Not_A_Module']) await mkdir(join(root, folder));
  const warnings: unknown[] = [];
  const log: FastifyBaseLogger = {
    level: 'info',
    fatal: noop,
    error: noop,
    warn: (...args: unknown[]) => void warnings.push(args),
    info: noop,
    debug: noop,
    trace: noop,
    silent: noop,
    child: () => log,
  };
  const routers = await discoverModules({
    roots: [root],
    reserved: [],
    deps: {
      run: createFakeDesktop(),
      fetch,
      log,
      zones: new Set(),
      focusHistory: createFocusHistory(openDb(':memory:')),
      capabilities: createCapabilityRegistry(),
      desktopNotify: () => false,
    },
    dbPath: ':memory:',
    config: {},
    onClose: () => {},
  });
  assert.deepEqual(Object.keys(routers), []);
  assert.deepEqual(warnings, []);
});

void test('a module that fails is reported as failed and its log line carries no payload', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-discovery-failed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const api = new URL('./module.ts', import.meta.url).href;
  await mkdir(join(root, 'picky'));
  await writeFile(
    join(root, 'picky', 'server.ts'),
    `import { defineModule, z } from ${JSON.stringify(api)};
     export default defineModule({ name: 'picky', config: z.object({ count: z.number() }), create: () => { throw new Error('never created'); } });`,
  );
  const warnings: unknown[] = [];
  const log: FastifyBaseLogger = {
    level: 'info',
    fatal: noop,
    error: noop,
    warn: (...args: unknown[]) => void warnings.push(args),
    info: noop,
    debug: noop,
    trace: noop,
    silent: noop,
    child: () => log,
  };
  const states = createModuleStates();
  await discoverModules({
    roots: [root],
    reserved: [],
    deps: {
      run: createFakeDesktop(),
      fetch,
      log,
      zones: new Set(),
      focusHistory: createFocusHistory(openDb(':memory:')),
      capabilities: createCapabilityRegistry(),
      desktopNotify: () => false,
    },
    dbPath: ':memory:',
    config: { picky: { count: 'PAYLOAD-MARKER' } },
    onClose: () => {},
    states,
  });
  const [picky] = states.list();
  assert.equal(picky?.name, 'picky');
  assert.equal(picky?.status, 'failed');
  assert.ok(picky.schema, 'a failed module keeps its schema so settings can fix it');
  assert.equal(JSON.stringify(warnings).includes('PAYLOAD-MARKER'), false);
  assert.equal(warnings.length, 1);
});

void test('an off discovered module is not created and its database file is left as it was', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'hub-discovery-off-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const dbPath = join(state, 'hub.db');
  const moduleDb = join(state, 'modules', 'hello.db');
  const build = (modulesOff: string[]) =>
    buildServer({
      dbPath,
      deps: { run: createFakeDesktop() },
      exampleModules: true,
      config: { ...emptyConfig, modulesOff },
    });
  const greet = (app: ReturnType<typeof build>) =>
    app.inject({
      method: 'POST',
      url: '/trpc/hello.greet',
      headers: { 'content-type': 'application/json' },
      payload: {},
    });

  // Off from the first start: the module's file is never even created.
  const fresh = build(['hello']);
  assert.equal((await fresh.inject('/trpc/hello.state')).statusCode, 404);
  await fresh.close();
  await assert.rejects(stat(moduleDb));

  // On: it writes data. Off again: same bytes and mtime. On again: the data is back.
  const on = build([]);
  assert.equal((await greet(on)).statusCode, 200);
  await on.close();
  const before = { bytes: await readFile(moduleDb), mtime: (await stat(moduleDb)).mtimeMs };
  const off = build(['hello']);
  assert.equal((await off.inject('/trpc/hello.state')).statusCode, 404);
  const listed = (await off.inject('/trpc/settings.modules')).json().result.data;
  assert.deepEqual(
    listed.find((m: { name: string }) => m.name === 'hello'),
    {
      name: 'hello',
      kind: 'private',
      status: 'off',
      hasConfig: true,
      benefit: 'un saluto di esempio, utile per scrivere un modulo nuovo',
    },
  );
  await off.close();
  assert.deepEqual(await readFile(moduleDb), before.bytes);
  assert.equal((await stat(moduleDb)).mtimeMs, before.mtime);
  const back = build([]);
  t.after(() => back.close());
  assert.equal((await back.inject('/trpc/hello.state')).json().result.data.count, 1);
});

void test('duplicate module in a later root is skipped with a warning and keeps the first root state', async (t) => {
  const firstRoot = await mkdtemp(join(tmpdir(), 'hub-discovery-r1-'));
  const secondRoot = await mkdtemp(join(tmpdir(), 'hub-discovery-r2-'));
  t.after(async () => {
    await rm(firstRoot, { recursive: true, force: true });
    await rm(secondRoot, { recursive: true, force: true });
  });
  const api = JSON.stringify(new URL('./module.ts', import.meta.url).href);
  const trpc = JSON.stringify(new URL('./trpc.ts', import.meta.url).href);
  for (const [root, value] of [
    [firstRoot, 'first'],
    [secondRoot, 'second'],
  ] as const) {
    await mkdir(join(root, 'dup'), { recursive: true });
    await writeFile(
      join(root, 'dup', 'server.ts'),
      `import { defineModule } from ${api}; import { router, protectedProcedure } from ${trpc};
       export default defineModule({ name: 'dup', create: () => ({ router: router({ state: protectedProcedure.query(() => ${JSON.stringify(value)}) }) }) });`,
    );
  }
  const warnings: unknown[] = [];
  const log: FastifyBaseLogger = {
    level: 'info',
    fatal: noop,
    error: noop,
    warn: (...args: unknown[]) => void warnings.push(args),
    info: noop,
    debug: noop,
    trace: noop,
    silent: noop,
    child: () => log,
  };
  const states = createModuleStates();
  const routers = await discoverModules({
    roots: [firstRoot, secondRoot],
    reserved: [],
    deps: {
      run: createFakeDesktop(),
      fetch,
      log,
      zones: new Set(),
      focusHistory: createFocusHistory(openDb(':memory:')),
      capabilities: createCapabilityRegistry(),
      desktopNotify: () => false,
    },
    dbPath: ':memory:',
    config: {},
    onClose: () => {},
    states,
  });
  assert.deepEqual(Object.keys(routers), ['dup']);
  assert.equal(states.get('dup')?.status, 'on');
  assert.equal(warnings.length, 1);
});

void test('dependency discovery orders providers, isolates cycles and missing or disabled dependencies', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-discovery-deps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const api = JSON.stringify(new URL('./module.ts', import.meta.url).href);
  const trpc = JSON.stringify(new URL('./trpc.ts', import.meta.url).href);
  const fixtures = {
    alpha: `requires: ['clock'], create: ({ capabilities }) => ({ router: router({ state: protectedProcedure.query(() => capabilities.get('clock')) }) })`,
    zeta: `provides: ['clock'], create: ({ capabilities }) => { capabilities.register('clock', 42); return { router: router({}) }; }`,
    missing: `requires: ['absent'], create: () => { throw new Error('never called'); }`,
    first: `requires: ['second'], create: () => ({ router: router({}) })`,
    second: `requires: ['first'], create: () => ({ router: router({}) })`,
    disabled: `create: () => { throw new Error('never called'); }`,
    blocked: `requires: ['disabled'], create: () => ({ router: router({}) })`,
    broken: `provides: ['leaked'], create: ({ capabilities }) => { capabilities.register('leaked', true); throw new Error('broken'); }`,
    leak: `requires: ['leaked'], create: () => ({ router: router({}) })`,
    aoptional: `optional: { clock: 'Mostra il tempo' }, create: ({ capabilities }) => ({ router: router({ state: protectedProcedure.query(() => capabilities.get('clock')) }) })`,
    byname: `requires: ['zeta'], create: () => ({ router: router({ state: protectedProcedure.query(() => 'ready') }) })`,
    optionalmissing: `optional: { absent: 'Aggiunge dati' }, create: () => ({ router: router({ state: protectedProcedure.query(() => 'ready') }) })`,
    optionalloop: `optional: { optionaluser: 'Aggiunge dati' }, create: () => ({ router: router({ state: protectedProcedure.query(() => 'ready') }) })`,
    optionaluser: `requires: ['optionalloop'], create: () => ({ router: router({ state: protectedProcedure.query(() => 'ready') }) })`,
    zzduplicate: `provides: ['clock'], create: () => ({ router: router({}) })`,
    zzunregistered: `provides: ['forgotten'], create: () => ({ router: router({}) })`,
  };
  for (const [name, definition] of Object.entries(fixtures)) {
    await mkdir(join(root, name));
    await writeFile(
      join(root, name, 'server.ts'),
      `import { defineModule } from ${api}; import { router, protectedProcedure } from ${trpc}; export default defineModule({ name: '${name}', ${definition} });`,
    );
  }
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    moduleRoots: [root],
    config: { ...emptyConfig, modulesOff: ['disabled'] },
  });
  t.after(() => app.close());
  for (const name of ['alpha', 'aoptional']) {
    const response = await app.inject(`/trpc/${name}.state`);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { result: { data: 42 } });
  }
  const response = await app.inject('/trpc/settings.modules');
  const states = response.json().result.data;
  for (const name of ['byname', 'optionalmissing', 'optionalloop', 'optionaluser']) {
    const response = await app.inject(`/trpc/${name}.state`);
    assert.equal(response.statusCode, 200, name);
    assert.deepEqual(response.json(), { result: { data: 'ready' } });
  }
  for (const name of ['missing', 'first', 'second', 'blocked', 'broken', 'leak', 'zzduplicate', 'zzunregistered']) {
    assert.equal(states.find((entry: { name: string }) => entry.name === name)?.status, 'failed', name);
  }
  assert.equal(states.find((entry: { name: string }) => entry.name === 'disabled')?.status, 'off');
  assert.equal((await app.inject('/trpc/audio.state')).statusCode, 200);
});

void test('discovered modules receive only the narrow job tracker, wired to core history', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-discovery-jobs-'));
  await mkdir(join(dir, 'demo'));
  const trpc = JSON.stringify(new URL('./trpc.ts', import.meta.url).href);
  await writeFile(
    join(dir, 'demo', 'server.ts'),
    `
    import { router, protectedProcedure } from ${trpc};
    export default { name: 'demo', create(deps) {
      const job = deps.trackJob('demo.work');
      job.log('Avviato');
      job.finish('completed');
      return { router: router({ state: protectedProcedure.query(() => ({
        tracker: typeof deps.trackJob, start: 'start' in deps, cancel: 'cancel' in deps,
        runner: 'jobs' in deps, db: 'db' in deps, id: job.id,
      })) }) };
    } };
  `,
  );
  const app = buildServer({
    config: emptyConfig,
    dbPath: ':memory:',
    moduleRoots: [dir],
    deps: { run: createFakeDesktop() },
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const state = (await app.inject('/trpc/demo.state')).json().result.data;
  assert.deepEqual(
    { ...state, id: undefined },
    { tracker: 'function', start: false, cancel: false, runner: false, db: false, id: undefined },
  );
  const rows = (await app.inject('/trpc/jobs.list')).json().result.data;
  assert.equal(rows.find((row: { id: string }) => row.id === state.id)?.status, 'completed');
  const input = encodeURIComponent(JSON.stringify({ jobId: state.id }));
  const output = (await app.inject(`/trpc/jobs.output?input=${input}`)).json().result.data;
  assert.equal(output[0].message, 'Avviato');
});

void test('trusted definitions remain available off while runtime actions, routes, jobs and hooks stay inactive', async (t) => {
  for (const enabled of [false, true]) {
    await t.test(enabled ? 'on control' : 'off', async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'hub-runtime-gating-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      await mkdir(join(root, 'fixture'));
      const eventsPath = join(root, 'events.jsonl');
      const configPath = join(root, 'config.json');
      const config = {
        ...emptyConfig,
        modulesOff: enabled ? [] : ['fixture'],
        modules: { fixture: { title: 'Fixture' } },
      };
      await writeFile(configPath, JSON.stringify(config));
      const api = JSON.stringify(new URL('./module.ts', import.meta.url).href);
      const trpc = JSON.stringify(new URL('./trpc.ts', import.meta.url).href);
      await writeFile(
        join(root, 'fixture', 'server.ts'),
        `
        import { appendFileSync } from 'node:fs';
        import { defineModule, z } from ${api};
        import { router, protectedProcedure } from ${trpc};
        const event = (name) => appendFileSync(${JSON.stringify(eventsPath)}, name + '\\n');
        event('import');
        export default defineModule({
          name: 'fixture',
          config: z.object({ title: z.string() }),
          create({ trackJob }) {
            event('create');
            const job = trackJob('fixture.startup');
            event('job');
            job.finish('completed', 0);
            return {
              router: router({ act: protectedProcedure.mutation(() => { event('action'); return true; }) }),
              routes(scope) {
                event('routes');
                scope.get('/effect', () => { event('http'); return { ok: true }; });
              },
              close() { event('close'); },
            };
          },
        });
      `,
      );
      const app = buildServer({
        dbPath: ':memory:',
        deps: { run: createFakeDesktop() },
        moduleRoots: [root],
        config,
        settings: { configPath },
      });
      t.after(() => app.close());
      const listed = (await app.inject('/trpc/settings.modules')).json().result.data;
      assert.deepEqual(
        listed.find((entry: { name: string }) => entry.name === 'fixture'),
        {
          name: 'fixture',
          kind: 'private',
          status: enabled ? 'on' : 'off',
          hasConfig: true,
        },
      );
      const settings = await app.inject({
        url: '/trpc/settings.config',
        query: { input: JSON.stringify({ module: 'fixture' }) },
      });
      assert.equal(settings.statusCode, 200);
      assert.equal(settings.json().result.data.schema.properties.title.type, 'string');
      assert.deepEqual(settings.json().result.data.value, { title: 'Fixture' });
      const action = await app.inject({ method: 'POST', url: '/trpc/fixture.act', payload: {} });
      assert.equal(action.statusCode, enabled ? 200 : 404);
      assert.equal((await app.inject('/m/fixture/effect')).statusCode, enabled ? 200 : 404);
      await app.close();
      assert.deepEqual(
        (await readFile(eventsPath, 'utf8')).trim().split('\n'),
        enabled ? ['import', 'create', 'job', 'routes', 'action', 'http', 'close'] : ['import'],
      );
    });
  }
});

void test('a discovered specialist keeps its context ceiling, and one above the shared limit fails to load', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-discovery-specialist-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const trpc = JSON.stringify(new URL('./trpc.ts', import.meta.url).href);
  for (const [name, maxContextChars] of [
    ['tutor', 40_000],
    ['greedy', 40_001],
  ] as const) {
    await mkdir(join(root, name));
    // A plain object: defineModule would refuse the number before discovery reads it.
    await writeFile(
      join(root, name, 'server.ts'),
      `import { router } from ${trpc};
      export default {
        name: '${name}',
        specialist: { description: 'd', prompt: 'p', maxContextChars: ${maxContextChars} },
        create: () => ({ router: router({}) }),
      };`,
    );
  }
  const states = createModuleStates();
  const specialists: Array<{ name: string; maxContextChars?: number }> = [];
  const log: FastifyBaseLogger = {
    level: 'info',
    info: noop,
    error: noop,
    debug: noop,
    fatal: noop,
    trace: noop,
    silent: noop,
    warn: noop,
    child: () => log,
  };
  await discoverModules({
    roots: [root],
    reserved: [],
    deps: {
      run: createFakeDesktop(),
      fetch,
      log,
      zones: new Set(),
      focusHistory: createFocusHistory(openDb(':memory:')),
      capabilities: createCapabilityRegistry(),
      desktopNotify: () => false,
    },
    dbPath: ':memory:',
    config: {},
    onClose: noop,
    states,
    onSpecialist: ({ name, maxContextChars }) => specialists.push({ name, maxContextChars }),
  });
  assert.deepEqual(specialists, [{ name: 'tutor', maxContextChars: 40_000 }]);
});

void test('module inbox writer fixes the writer name to the module name for discovered and public modules', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-discovery-inbox-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const api = JSON.stringify(new URL('./module.ts', import.meta.url).href);
  const trpc = JSON.stringify(new URL('./trpc.ts', import.meta.url).href);
  await mkdir(join(root, 'demo'));
  await writeFile(
    join(root, 'demo', 'server.ts'),
    `
      import { defineModule } from ${api};
      import { router, protectedProcedure } from ${trpc};
      export default defineModule({
        name: 'demo',
        create({ inbox }) {
          return {
            router: router({
              write: protectedProcedure.mutation(() =>
                inbox.write(Object.assign({ title: 'Da modulo', summary: 'Riepilogo', link: '/desk/demo' }, { writer: 'brief' })),
              ),
            }),
          };
        },
      });
    `,
  );
  const publicTestModule = defineModule({
    name: 'pubtest',
    create({ inbox }) {
      return {
        router: router({
          write: protectedProcedure.mutation(() =>
            inbox.write(Object.assign({ title: 'Da pubblico', summary: 'Riepilogo pubblico' }, { writer: 'calendar' })),
          ),
        }),
      };
    },
  });
  const app = buildServer({
    config: emptyConfig,
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [publicTestModule] },
    moduleRoots: [root],
  });
  t.after(() => app.close());

  const discoveredWrite = await app.inject({ method: 'POST', url: '/trpc/demo.write', payload: {} });
  assert.equal(discoveredWrite.statusCode, 200);
  const publicWrite = await app.inject({ method: 'POST', url: '/trpc/pubtest.write', payload: {} });
  assert.equal(publicWrite.statusCode, 200);

  const inboxRes = await app.inject('/trpc/inbox.list');
  assert.equal(inboxRes.statusCode, 200);
  const items: Array<{ writer: string; title: string; link: string | null }> = inboxRes.json().result.data;
  assert.equal(items.length, 2);
  assert.deepEqual(
    items.map(({ writer, title, link }) => ({ writer, title, link })),
    [
      { writer: 'pubtest', title: 'Da pubblico', link: null },
      { writer: 'demo', title: 'Da modulo', link: '/desk/demo' },
    ],
  );
});

void test('declared tools warn and appear in settings.modules when missing, skip off and proxied modules, and refuse invalid names', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-discovery-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const api = JSON.stringify(new URL('./module.ts', import.meta.url).href);
  const trpc = JSON.stringify(new URL('./trpc.ts', import.meta.url).href);
  const fixtures = {
    needsmissing: `tools: ['pdftotext', 'presenttool'], create: () => ({ router: router({ ping: protectedProcedure.query(() => 'ok') }) })`,
    needspresent: `tools: ['presenttool'], create: () => ({ router: router({ ping: protectedProcedure.query(() => 'ok') }) })`,
    needsoff: `tools: ['pdftotext'], create: () => ({ router: router({}) })`,
    needsdesktop: `runsOn: 'capability:desktop', tools: ['pdftotext'], create: () => ({ router: router({ ping: protectedProcedure.query(() => 'ok') }) })`,
    badtool: `tools: ['../bin/sh'], create: () => ({ router: router({}) })`,
  };
  for (const [name, definition] of Object.entries(fixtures)) {
    await mkdir(join(root, name));
    await writeFile(
      join(root, name, 'server.ts'),
      `import { defineModule } from ${api}; import { router, protectedProcedure } from ${trpc};
       export default defineModule({ name: '${name}', ${definition} });`,
    );
  }
  await mkdir(join(root, 'rawbadtool'));
  await writeFile(
    join(root, 'rawbadtool', 'server.ts'),
    `import { router } from ${trpc};
     export default { name: 'rawbadtool', tools: ['bad name'], create: () => ({ router: router({}) }) };`,
  );

  const warnings: unknown[] = [];
  const log: FastifyBaseLogger = {
    level: 'info',
    fatal: noop,
    error: noop,
    warn: (...args: unknown[]) => void warnings.push(args),
    info: noop,
    debug: noop,
    trace: noop,
    silent: noop,
    child: () => log,
  };
  const checked: string[] = [];
  const hasTool = (name: string) => {
    checked.push(name);
    return name === 'presenttool';
  };
  const states = createModuleStates();
  const routers = await discoverModules({
    roots: [root],
    reserved: [],
    deps: {
      run: createFakeDesktop(),
      fetch,
      log,
      zones: new Set(),
      focusHistory: createFocusHistory(openDb(':memory:')),
      capabilities: createCapabilityRegistry(),
      desktopNotify: () => false,
    },
    dbPath: ':memory:',
    config: {},
    onClose: () => {},
    states,
    off: ['needsoff'],
    role: 'primary',
    hasTool,
  });

  // Missing tool warns and reports on the state, but the module stays on.
  assert.equal(typeof routers.needsmissing, 'object');
  assert.equal(states.get('needsmissing')?.status, 'on');
  assert.deepEqual(states.get('needsmissing')?.missingTools, ['pdftotext']);
  assert.equal(states.get('needspresent')?.status, 'on');
  assert.equal(states.get('needspresent')?.missingTools, undefined);
  assert.equal(states.get('needsoff')?.status, 'off');
  assert.equal(states.get('needsoff')?.missingTools, undefined);
  assert.equal(states.get('needsdesktop')?.status, 'off');
  assert.equal(states.get('needsdesktop')?.missingTools, undefined);
  assert.equal(states.get('badtool')?.status, 'failed');
  assert.equal(states.get('rawbadtool')?.status, 'failed');
  assert.deepEqual(checked, ['pdftotext', 'presenttool', 'presenttool']);
  assert.equal(
    warnings.some(
      (entry) => JSON.stringify(entry).includes('needsmissing') && JSON.stringify(entry).includes('pdftotext'),
    ),
    true,
  );
  assert.throws(() => defineModule({ name: 'badinline', tools: ['a;b'], create: () => ({ router: router({}) }) }));

  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), hasTool: (name) => name === 'presenttool' },
    moduleRoots: [root],
    onlyModules: ['needsmissing', 'needspresent', 'needsoff'],
    config: { ...emptyConfig, modulesOff: ['needsoff'] },
  });
  t.after(() => app.close());
  assert.equal((await app.inject('/trpc/needsmissing.ping')).statusCode, 200);
  const listed: Array<{ name: string; status: string; missingTools?: string[] }> = (
    await app.inject('/trpc/settings.modules')
  ).json().result.data;
  assert.deepEqual(listed.find((m) => m.name === 'needsmissing')?.missingTools, ['pdftotext']);
  assert.equal(listed.find((m) => m.name === 'needspresent')?.missingTools, undefined);
  assert.equal(Object.hasOwn(listed.find((m) => m.name === 'needspresent') ?? {}, 'missingTools'), false);
  assert.equal(listed.find((m) => m.name === 'needsoff')?.missingTools, undefined);
});
