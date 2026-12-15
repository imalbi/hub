import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { emptyConfig, type Config } from './core/config.ts';
import { buildServer } from './server.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';

function webRootFixture(t: { after: (fn: () => void) => void }) {
  const webRoot = mkdtempSync(join(tmpdir(), 'hub-desk-redirect-'));
  t.after(() => rmSync(webRoot, { recursive: true, force: true }));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Local desk</title>');
  return webRoot;
}

void test('D1: a linked secondary serves no UI: every page path goes to the same path on the primary, query kept', async (t) => {
  const fx = await startNodePairFixture(t, { secondaryWebRoot: webRootFixture(t) });
  for (const path of ['/', '/desk', '/desk/media', '/desk/lavoro?tab=jobs&q=a%20b', '/deck', '/deck/media', '/chat']) {
    const res = await fx.secondary.inject({ method: 'GET', url: path });
    assert.equal(res.statusCode, 302, path);
    assert.equal(res.headers.location, `${fx.primaryUrl}${path}`, path);
  }
  // Files keep being served or refused locally; only page routes move.
  assert.equal((await fx.secondary.inject({ method: 'GET', url: '/index.html' })).statusCode, 200);
  assert.equal((await fx.secondary.inject({ method: 'GET', url: '/missing.js' })).statusCode, 404);
});

void test('D1: a standalone node and an unlinked secondary serve their own UI', async (t) => {
  const webRoot = webRootFixture(t);
  const standalone = buildServer({ dbPath: ':memory:', webRoot, config: emptyConfig });
  t.after(() => standalone.close());
  const unlinkedConfig: Config = {
    ...emptyConfig,
    server: {
      ...emptyConfig.server,
      role: 'secondary',
      nodeId: 'pc-main',
      primary: { url: 'http://192.0.2.1:4180', reconnectMs: 60_000 },
    },
  };
  const unlinked = buildServer({ dbPath: ':memory:', webRoot, config: unlinkedConfig });
  t.after(() => unlinked.close());
  for (const app of [standalone, unlinked]) {
    for (const path of ['/', '/desk', '/desk/media?x=1', '/deck', '/chat']) {
      const res = await app.inject({ method: 'GET', url: path });
      assert.equal(res.statusCode, 200, path);
      assert.match(res.body, /Local desk/);
    }
  }
});
