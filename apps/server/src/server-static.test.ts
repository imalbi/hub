import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { emptyConfig } from './core/config.ts';
import { buildServer } from './server.ts';

process.env.NODE_ENV = 'test';

const webRoot = mkdtempSync(join(tmpdir(), 'hub-web-'));
mkdirSync(join(webRoot, 'assets'));
writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Hub app</title>');
writeFileSync(join(webRoot, 'assets', 'app.js'), 'console.log("app")');
for (const file of [
  'entry-AbCd123_.js',
  'entry-AbCd123_.css',
  'font-AbCd123_.woff2',
  'config-AbCd123_.json',
  'page-AbCd123_.html',
]) {
  writeFileSync(join(webRoot, 'assets', file), 'fixture');
}
writeFileSync(join(webRoot, 'config.json'), '{}');
const app = buildServer({ dbPath: ':memory:', webRoot });
after(() => app.close());

void test('the built app is served, with index.html for the client-side routes', async () => {
  for (const url of ['/', '/deck', '/desk', '/anything/else']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 200, url);
    assert.match(res.body, /Hub app/, url);
  }
  const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
  assert.equal(asset.statusCode, 200);
  assert.match(asset.body, /console\.log/);
  for (const url of ['/', '/desk']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 200, url);
    assert.equal(res.headers['x-frame-options'], 'DENY', url);
    assert.equal(res.headers['referrer-policy'], 'no-referrer', url);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', url);
    assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin', url);
    assert.equal(res.headers['strict-transport-security'], undefined, url);
    const csp = res.headers['content-security-policy'] ?? '';
    assert.match(csp, /frame-ancestors 'none'/, url);
    assert.match(csp, /object-src 'none'/, url);
    assert.match(csp, /base-uri 'none'/, url);
    assert.match(csp, /script-src 'self'/, url);
    assert.doesNotMatch(csp, /unsafe-eval/, url);
    assert.doesNotMatch(csp, /upgrade-insecure-requests/, url);
  }
});

void test('a missing file is a 404, not the app', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/assets/missing.js' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/deck' })).statusCode, 404);
});

void test('the API is not shadowed by the fallback', async () => {
  const known = await app.inject({ method: 'GET', url: '/trpc/health' });
  assert.equal(known.json().result.data.ok, true);
  const unknown = await app.inject({ method: 'GET', url: '/trpc/nope' });
  assert.equal(unknown.statusCode, 404);
  assert.doesNotMatch(unknown.body, /Hub app/);
  const missingCover = await app.inject({ method: 'GET', url: '/m/missing/nope' });
  assert.equal(missingCover.statusCode, 404);
  assert.doesNotMatch(missingCover.body, /Hub app/);
  const disabledMcp = buildServer({
    dbPath: ':memory:',
    webRoot,
    config: { ...emptyConfig, mcp: { ...emptyConfig.mcp, enabled: false } },
  });
  try {
    const mcpOff = await disabledMcp.inject({ method: 'GET', url: '/mcp' });
    assert.equal(mcpOff.statusCode, 404);
    assert.doesNotMatch(mcpOff.body, /Hub app/);
  } finally {
    await disabledMcp.close();
  }
});

void test('without a web root nothing but the API answers', async () => {
  const bare = buildServer({ dbPath: ':memory:' });
  assert.equal((await bare.inject({ method: 'GET', url: '/deck' })).statusCode, 404);
  await bare.close();
});

void test('only hashed build assets are immutable; HTML and config revalidate', async () => {
  for (const file of ['entry-AbCd123_.js', 'entry-AbCd123_.css', 'font-AbCd123_.woff2']) {
    const response = await app.inject(`/assets/${file}?v=1`);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'public, max-age=31536000, immutable');
  }
  for (const url of [
    '/',
    '/index.html',
    '/desk',
    '/deck',
    '/config.json',
    '/assets/app.js',
    '/assets/config-AbCd123_.json',
    '/assets/page-AbCd123_.html',
  ]) {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-cache', url);
  }
  const initial = await app.inject('/deck');
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Hub app updated fixture</title>');
  const fresh = await app.inject({ url: '/deck', headers: { 'if-none-match': String(initial.headers.etag) } });
  assert.equal(fresh.statusCode, 200);
  assert.match(fresh.body, /updated fixture/);
  assert.equal(fresh.headers['cache-control'], 'no-cache');
});

void test('A18: /node is never the app fallback', async () => {
  for (const url of ['/node', '/node/ws', '/node/anything']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 404, url);
    // /node/ws is a WebSocket-only route since A7: a plain GET gets @fastify/websocket's bodiless 404.
    if (url !== '/node/ws') assert.deepEqual(res.json(), { error: 'Not found' }, url);
  }
});

void test('/desk, /desk/*, /chat, and /chat/* rewrite the PWA manifest link to desk.webmanifest while /deck keeps manifest.webmanifest', async () => {
  const manifestRoot = mkdtempSync(join(tmpdir(), 'hub-desk-manifest-'));
  writeFileSync(
    join(manifestRoot, 'index.html'),
    '<!doctype html><head><link rel="manifest" href="/manifest.webmanifest" /></head><title>Hub</title>',
  );
  writeFileSync(join(manifestRoot, 'chat-sw.js'), 'self.addEventListener("push", () => {});');
  const deskApp = buildServer({ dbPath: ':memory:', webRoot: manifestRoot });
  try {
    const deck = await deskApp.inject({ method: 'GET', url: '/deck' });
    assert.equal(deck.statusCode, 200);
    assert.match(deck.body, /href="\/manifest\.webmanifest"/);

    for (const url of ['/desk', '/desk/assistant', '/chat', '/chat/thread']) {
      const desk = await deskApp.inject({ method: 'GET', url });
      assert.equal(desk.statusCode, 200, url);
      assert.equal(desk.headers['cache-control'], 'no-cache', url);
      assert.match(desk.body, /href="\/desk\.webmanifest"/, url);
      assert.match(desk.headers['content-security-policy'] ?? '', /worker-src 'self'/);
    }

    // A guest's Home screen icon opens the guest's page, not the deck.
    const guest = await deskApp.inject({ method: 'GET', url: '/ospite' });
    assert.match(guest.body, /href="\/guest\.webmanifest"/);

    const sw = await deskApp.inject({ method: 'GET', url: '/chat-sw.js' });
    assert.equal(sw.statusCode, 200);
    assert.equal(sw.headers['cache-control'], 'no-cache');
    assert.match(sw.headers['content-type'] ?? '', /javascript/);
    assert.match(sw.body, /addEventListener\("push"/);
  } finally {
    await deskApp.close();
  }
});
