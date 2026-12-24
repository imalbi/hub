import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  demoEnvironment,
  extractModuleImports,
  extractModuleScripts,
  formatDemoBanner,
  parseDemoArgs,
  prepareDemo,
} from './demo.ts';

void test('demo overrides inherited real module roots, build, ports and fixture storage', (t) => {
  for (const key of [
    'HUB_MODULES_ROOT',
    'HUB_INSTALLED_MODULES_ROOT',
    'HUB_E2E_DIST',
    'HUB_E2E_TMP',
    'HUB_VITE_CACHE',
  ]) {
    const previous = process.env[key];
    process.env[key] = 'real-data';
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const env = demoEnvironment('demo-data', 1234, 5678);
  assert.equal(env.HUB_MODULES_ROOT, join('demo-data', 'empty'));
  assert.equal(env.HUB_INSTALLED_MODULES_ROOT, join('demo-data', 'empty'));
  assert.equal(env.HUB_E2E_DIST, join('demo-data', 'empty'));
  assert.equal(env.HUB_E2E_TMP, 'demo-data');
  assert.equal(env.HUB_VITE_CACHE, join('demo-data', 'vite'));
  assert.equal(env.HUB_EXAMPLE_MODULES, '0');
  assert.equal(env.HUB_E2E_ASSISTANT, '1');
  assert.equal(env.HUB_PORT, '1234');
  assert.equal(env.HUB_E2E_WEB_PORT, '5678');
});

void test('extractModuleScripts returns only local module script src paths and decodes HTML entities', () => {
  const html = [
    '<script type="module" src="/@vite/client"></script>',
    '<script type="module" src="/index.html?html-proxy&amp;index=0.js"></script>',
    '<script type="module">import "inline";</script>',
    '<script src="/classic.js"></script>',
    '<script type="module" src="https://example.test/ext.js"></script>',
    '<script src="/src/main.tsx" type="module"></script>',
  ].join('\n');
  assert.deepEqual(extractModuleScripts(html), ['/@vite/client', '/index.html?html-proxy&index=0.js', '/src/main.tsx']);
});

void test('extractModuleImports finds local static and dynamic Vite module specifiers', () => {
  const code = [
    'import "/@vite/client";',
    'import { App } from "/src/app.tsx";',
    'export * from "/src/reexport.ts";',
    'const lazy = () => import("/src/routes/desk.tsx?tsr-split=component");',
    'const ext = import("https://example.test/mod.js");',
    'const api = fetch("/trpc/health");',
    'const proto = import("//cdn.example.test/x.js");',
  ].join('\n');
  assert.deepEqual(extractModuleImports(code), [
    '/@vite/client',
    '/src/app.tsx',
    '/src/reexport.ts',
    '/src/routes/desk.tsx?tsr-split=component',
  ]);
});

void test('prepareDemo waits for server health, seeds, then warms /desk and its entry scripts', async () => {
  const calls: string[] = [];
  let healthChecks = 0;
  let deskChecks = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url.endsWith('/trpc/health')) {
      healthChecks++;
      return new Response(healthChecks < 2 ? 'starting' : '{}', { status: healthChecks < 2 ? 503 : 200 });
    }
    if (url.endsWith('/desk')) {
      deskChecks++;
      if (deskChecks < 2) throw new TypeError('fetch failed');
      return new Response(
        '<script type="module" src="/@vite/client"></script><script type="module" src="/src/main.tsx"></script>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (url.endsWith('/src/main.tsx')) {
      return new Response('import "/src/app.tsx";\nimport("/src/routes/desk.tsx?tsr-split=component");', {
        status: 200,
        headers: { 'content-type': 'text/javascript' },
      });
    }
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/javascript' } });
  };
  let seeded = '';
  const result = await prepareDemo({
    serverUrl: 'http://localhost:4100',
    webUrl: 'http://localhost:5100',
    fetchImpl,
    seedImpl: async (url) => {
      seeded = url;
      calls.push(`SEED:${url}`);
    },
    timeoutMs: 2_000,
    intervalMs: 1,
  });

  assert.equal(result.ready, true);
  assert.equal(seeded, 'http://localhost:4100');
  const seedIndex = calls.indexOf('SEED:http://localhost:4100');
  assert.ok(seedIndex >= 2, 'seed should run after server health succeeds');
  assert.ok(calls.indexOf('http://localhost:5100/desk') > seedIndex, 'web warmup should start after seed');
  assert.ok(calls.includes('http://localhost:5100/@vite/client'));
  assert.ok(calls.includes('http://localhost:5100/src/main.tsx'));
  assert.ok(calls.includes('http://localhost:5100/src/app.tsx'));
  assert.ok(calls.includes('http://localhost:5100/src/routes/desk.tsx?tsr-split=component'));
});

void test('prepareDemo returns ready=false when timeout expires', async () => {
  const fetchImpl: typeof fetch = async () => {
    throw new TypeError('fetch failed');
  };
  const result = await prepareDemo({
    serverUrl: 'http://localhost:4100',
    webUrl: 'http://localhost:5100',
    fetchImpl,
    seedImpl: async () => {},
    timeoutMs: 20,
    intervalMs: 5,
  });
  assert.equal(result.ready, false);
});

void test('formatDemoBanner warns about slow first page only when warmup did not finish', () => {
  const ready = formatDemoBanner(5100, '/tmp/demo', true);
  assert.match(ready, /Demo: http:\/\/localhost:5100\/desk/);
  assert.match(ready, /Deck: http:\/\/localhost:5100\/deck/);
  assert.doesNotMatch(ready, /slow/i);

  const slow = formatDemoBanner(5100, '/tmp/demo', false);
  assert.match(slow, /Demo: http:\/\/localhost:5100\/desk/);
  assert.match(slow, /first page may be slow/i);
});

void test('parseDemoArgs recognizes --full and rejects unknown flags', () => {
  assert.deepEqual(parseDemoArgs([]), { full: false });
  assert.deepEqual(parseDemoArgs(['--full']), { full: true });
  assert.throws(() => parseDemoArgs(['--unknown']), /unknown/i);
});

void test('demoEnvironment accepts a temporary modulesRoot for --full without exposing personal folders', () => {
  const customRoot = join('demo-data', 'modules');
  const env = demoEnvironment('demo-data', 1234, 5678, customRoot);
  assert.equal(env.HUB_MODULES_ROOT, customRoot);
  assert.equal(env.HUB_INSTALLED_MODULES_ROOT, join('demo-data', 'empty'));
  assert.equal(env.HUB_EXAMPLE_MODULES, '0');
  const forbidden = ['local', 'installed', 'repos'].map((suffix) => `modules.${suffix}`);
  for (const key of [
    'HUB_MODULES_ROOT',
    'HUB_INSTALLED_MODULES_ROOT',
    'HUB_E2E_DIST',
    'HUB_E2E_TMP',
    'HUB_VITE_CACHE',
  ]) {
    const value = env[key] ?? '';
    for (const dir of forbidden) assert.ok(!value.includes(dir), `${key} must not reference ${dir}`);
  }
});
