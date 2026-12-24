import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_DEMO_CATALOG,
  demoCatalogDir,
  demoRefreshHint,
  parseCatalogModules,
  planDemoFull,
  resolveCatalogUrl,
  seedFullDemoLavoro,
  seedFullDemoStudy,
} from './demo-full.ts';

void test('resolveCatalogUrl uses default public catalog unless HUB_DEMO_CATALOG is set', () => {
  assert.equal(resolveCatalogUrl({}), DEFAULT_DEMO_CATALOG);
  assert.equal(resolveCatalogUrl({ HUB_DEMO_CATALOG: '   ' }), DEFAULT_DEMO_CATALOG);
  assert.equal(resolveCatalogUrl({ HUB_DEMO_CATALOG: 'https://example.test/cat.git' }), 'https://example.test/cat.git');
  assert.equal(resolveCatalogUrl({ HUB_DEMO_CATALOG: '/tmp/local-catalog' }), '/tmp/local-catalog');
});

void test('planDemoFull schedules a shallow git clone after -- for a fresh checkout', () => {
  const hubRoot = '/hub';
  const modulesRoot = '/tmp/demo/modules';
  const plan = planDemoFull({
    hubRoot,
    modulesRoot,
    catalogUrl: DEFAULT_DEMO_CATALOG,
    catalogExists: false,
    modules: [
      { name: 'study', path: 'study', needsInstall: true },
      { name: 'weather', path: 'weather', needsInstall: false },
    ],
  });

  assert.equal(plan.catalogDir, demoCatalogDir(hubRoot));
  assert.deepEqual(plan.clone, {
    command: 'git',
    args: ['clone', '--depth', '1', '--', DEFAULT_DEMO_CATALOG, join(hubRoot, 'modules.demo')],
  });
  assert.equal(plan.refreshHint, null);
  assert.deepEqual(plan.installs, [
    {
      name: 'study',
      command: 'pnpm',
      args: [
        'install',
        '--dir',
        join(hubRoot, 'modules.demo', 'study'),
        '--ignore-scripts',
        '--frozen-lockfile',
        '--ignore-workspace',
      ],
    },
  ]);
  assert.deepEqual(plan.links, [
    {
      name: 'study',
      dir: join(modulesRoot, 'study'),
      serverTarget: join(hubRoot, 'modules.demo', 'study', 'e2e', 'root', 'study', 'server.ts'),
      uiTarget: join(hubRoot, 'modules.demo', 'study', 'e2e', 'root', 'study', 'ui.tsx'),
    },
    {
      name: 'weather',
      dir: join(modulesRoot, 'weather'),
      serverTarget: join(hubRoot, 'modules.demo', 'weather', 'e2e', 'root', 'weather', 'server.ts'),
      uiTarget: join(hubRoot, 'modules.demo', 'weather', 'e2e', 'root', 'weather', 'ui.tsx'),
    },
  ]);
});

void test('planDemoFull reuses an existing clone without pulling or deleting and reports refresh hint', () => {
  const hubRoot = '/hub';
  const plan = planDemoFull({
    hubRoot,
    modulesRoot: '/tmp/demo/modules',
    catalogUrl: DEFAULT_DEMO_CATALOG,
    catalogExists: true,
    modules: [{ name: 'sites', path: 'sites', needsInstall: false }],
  });

  assert.equal(plan.clone, null);
  assert.equal(plan.refreshHint, demoRefreshHint(join(hubRoot, 'modules.demo')));
  assert.match(plan.refreshHint ?? '', /modules\.demo/);
  assert.deepEqual(plan.installs, []);
});

void test('planDemoFull passes a custom address starting with - after --', () => {
  const oddUrl = '--upload-pack=evil';
  const plan = planDemoFull({
    hubRoot: '/hub',
    modulesRoot: '/tmp/demo/modules',
    catalogUrl: oddUrl,
    catalogExists: false,
    modules: [],
  });

  assert.ok(plan.clone);
  const sep = plan.clone.args.indexOf('--');
  assert.ok(sep >= 0, 'git clone arguments must include -- before the repository address');
  assert.equal(plan.clone.args[sep + 1], oddUrl);
});

void test('parseCatalogModules accepts valid module entries and rejects unsafe names or paths', () => {
  const parsed = parseCatalogModules({
    version: 1,
    modules: [
      { name: 'study', path: 'study' },
      { name: 'BadName', path: 'bad' },
      { name: 'escape', path: '../outside' },
      { name: 'nested', path: 'a/b' },
      { name: 'weather', path: 'weather' },
    ],
  });

  assert.deepEqual(parsed, [
    { name: 'study', path: 'study' },
    { name: 'weather', path: 'weather' },
  ]);
});

void test('seedFullDemoStudy activates example.json and enables study every weekday', async () => {
  const calls: { url: string; body: unknown }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, body });
    return Response.json({ result: { data: { ok: true } } });
  };

  await seedFullDemoStudy('http://localhost:4100', fetchImpl);

  assert.deepEqual(
    calls.map((c) => c.url),
    [
      'http://localhost:4100/trpc/study.rereadInbox',
      'http://localhost:4100/trpc/study.activate',
      'http://localhost:4100/trpc/study.setMix',
      'http://localhost:4100/trpc/study.setAvailability',
    ],
  );
  assert.deepEqual(calls[1]?.body, { name: 'example.json' });
  assert.deepEqual(calls[2]?.body, { hours: 28, mix: { 'example:a': 60, 'example:b': 40 } });
  assert.deepEqual(calls[3]?.body, { weekdays: [0, 1, 2, 3, 4, 5, 6], maxSubjects: 2 });
});

void test('seedFullDemoLavoro starts a collection and reports a refusal', async () => {
  const urls: string[] = [];
  await seedFullDemoLavoro('http://localhost:4100', async (input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return Response.json({ result: { data: { started: true } } });
  });
  assert.deepEqual(urls, ['http://localhost:4100/trpc/lavoro.raccogli']);
  await assert.rejects(
    seedFullDemoLavoro('http://localhost:4100', async () => new Response('no', { status: 404 })),
    /lavoro\.raccogli: HTTP 404/,
  );
});
