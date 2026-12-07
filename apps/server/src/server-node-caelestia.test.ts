import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { WebSocket } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { parseCaelestiaScheme } from './modules/theme/caelestia.ts';
import { themeValuesSchema } from './modules/theme/values.ts';
import { buildServer } from './server.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';

const fixtureSchemeText = readFileSync(new URL('./modules/theme/fixtures/scheme.json', import.meta.url), 'utf8');
const trpcDataEnvelope = z.object({ result: z.object({ data: z.unknown().optional() }) });

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 4500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (predicate(value)) return value;
    await sleep(25);
  }
  throw new Error('Timed out waiting for condition');
}

function connectSubscription(port: number, path: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, { headers: { Origin: 'http://127.0.0.1:5173' } });
  const queue: unknown[] = [];
  const waiting: Array<(message: unknown) => void> = [];
  ws.addEventListener('message', (event) => {
    const message: unknown = JSON.parse(String(event.data));
    const waiter = waiting.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')));
  });
  async function subscribe() {
    await opened;
    ws.send(JSON.stringify({ id: 1, method: 'subscription', params: { path } }));
  }
  function next(ms = 4500): Promise<unknown> {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      waiting.push(resolve);
      setTimeout(() => reject(new Error(`No WS message within ${ms}ms`)), ms).unref();
    });
  }
  return { subscribe, next, close: () => ws.close() };
}

void test('R4: primary theme.caelestia returns secondary colors and rewriting scheme reaches primary theme.onCaelestia', async (t) => {
  const schemeDir = mkdtempSync(join(tmpdir(), 'hub-caelestia-scheme-'));
  t.after(() => rmSync(schemeDir, { recursive: true, force: true }));
  const schemePath = join(schemeDir, 'scheme.json');
  writeFileSync(schemePath, fixtureSchemeText, 'utf8');

  const expected1 = parseCaelestiaScheme(fixtureSchemeText);
  assert.ok(expected1);
  const updatedText = fixtureSchemeText.replace('"primary": "8ECFF2"', '"primary": "AABBCC"');
  const expected2 = parseCaelestiaScheme(updatedText);
  assert.ok(expected2);

  const fx = await startNodePairFixture(t, { secondaryTheme: { caelestiaScheme: schemePath } });

  const initial = await waitFor(
    async () => {
      const res = await fx.primaryCall('GET', 'theme.caelestia');
      assert.equal(res.ok, true);
      return themeValuesSchema.nullable().parse(res.data);
    },
    (val) => val !== null,
  );
  assert.deepEqual(initial, expected1);

  const address = fx.primary.server.address();
  assert.ok(address && typeof address === 'object');
  const client = connectSubscription(address.port, 'theme.onCaelestia');
  t.after(() => client.close());
  await client.subscribe();
  assert.deepEqual(await client.next(), { id: 1, result: { type: 'started' } });
  const firstPush = await client.next();
  assert.deepEqual(firstPush, { id: 1, result: { type: 'data', data: expected1 } });

  writeFileSync(schemePath, updatedText, 'utf8');
  const secondPush = await client.next(4500);
  assert.deepEqual(secondPush, { id: 1, result: { type: 'data', data: expected2 } });
});

void test('R4: primary keeps last colors after secondary disconnects and fresh primary loads persisted scheme; corrupt file gives null', async (t) => {
  const schemeDir = mkdtempSync(join(tmpdir(), 'hub-caelestia-persist-'));
  t.after(() => rmSync(schemeDir, { recursive: true, force: true }));
  const schemePath = join(schemeDir, 'scheme.json');
  writeFileSync(schemePath, fixtureSchemeText, 'utf8');

  const expected = parseCaelestiaScheme(fixtureSchemeText);
  assert.ok(expected);

  const fx = await startNodePairFixture(t, { secondaryTheme: { caelestiaScheme: schemePath } });

  await waitFor(
    async () => {
      const res = await fx.primaryCall('GET', 'theme.caelestia');
      assert.equal(res.ok, true);
      return themeValuesSchema.nullable().parse(res.data);
    },
    (val) => val !== null,
  );

  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);

  const afterDisconnect = await fx.primaryCall('GET', 'theme.caelestia');
  assert.equal(afterDisconnect.ok, true);
  assert.deepEqual(themeValuesSchema.nullable().parse(afterDisconnect.data), expected);

  await fx.primary.close();

  const restarted = buildServer({
    dbPath: fx.primaryDb,
    deps: { buildId: 'test-build' },
    config: fx.primaryConfig,
  });
  const reloadedRes = await restarted.inject({ method: 'GET', url: '/trpc/theme.caelestia' });
  assert.equal(reloadedRes.statusCode, 200);
  assert.deepEqual(
    themeValuesSchema.nullable().parse(trpcDataEnvelope.parse(reloadedRes.json()).result.data),
    expected,
  );
  await restarted.close();

  writeFileSync(join(fx.dir, 'caelestia-scheme.json'), '{not-valid-json', 'utf8');
  const corruptPrimary = buildServer({
    dbPath: fx.primaryDb,
    deps: { buildId: 'test-build' },
    config: fx.primaryConfig,
  });
  const corruptRes = await corruptPrimary.inject({ method: 'GET', url: '/trpc/theme.caelestia' });
  assert.equal(corruptRes.statusCode, 200);
  assert.equal(themeValuesSchema.nullable().parse(trpcDataEnvelope.parse(corruptRes.json()).result.data), null);
  await corruptPrimary.close();
});
