import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, mock, test, type TestContext } from 'node:test';
import { z } from 'zod';
import { emptyConfig } from './core/config.ts';
import type { Run } from './core/exec.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';

afterEach(() => mock.timers.reset());

const REMOTE_MODULES = ['audio', 'media', 'system'] as const;

const moduleEntrySchema = z.object({
  name: z.string(),
  kind: z.enum(['public', 'private']),
  status: z.enum(['on', 'off', 'failed']),
  hasConfig: z.boolean(),
  reason: z.enum(['other-node', 'primary-node']).optional(),
  remote: z.boolean().optional(),
});

const registryEntrySchema = z.object({
  path: z.string(),
  kind: z.enum(['query', 'mutation']),
  label: z.string(),
  description: z.string(),
  danger: z.boolean(),
  deviceForbidden: z.boolean().optional(),
  pageOnly: z.boolean(),
  assistantRead: z.boolean(),
  job: z.boolean(),
  timeoutMs: z.number().optional(),
  schema: z.unknown(),
});

async function trpcGet<T>(app: ReturnType<typeof buildServer>, path: string, schema: z.ZodType<T>): Promise<T> {
  const res = await app.inject({ method: 'GET', url: `/trpc/${path}` });
  assert.equal(res.statusCode, 200, `${path}: ${res.body}`);
  return schema.parse(z.object({ result: z.object({ data: z.unknown() }) }).parse(res.json()).result.data);
}

async function seedPairedPeer(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-node-mount-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'hub.db');
  const first = buildServer({ dbPath, deps: { run: createFakeDesktop() }, config: emptyConfig });
  const codeRes = await first.inject({
    method: 'POST',
    url: '/trpc/pairing.createCode',
    headers: { 'content-type': 'application/json' },
    payload: { scope: 'node' },
  });
  const code = z.object({ result: z.object({ data: z.object({ code: z.string() }) }) }).parse(codeRes.json()).result
    .data.code;
  const redeemRes = await first.inject({
    method: 'POST',
    url: '/trpc/pairing.redeemNode',
    headers: { 'content-type': 'application/json' },
    payload: { code, nodeId: 'pc-main', name: 'PC' },
  });
  assert.equal(redeemRes.statusCode, 200);
  await first.close();
  return dbPath;
}

function isRemoteAction(path: string): boolean {
  return REMOTE_MODULES.some((mod) => path.startsWith(`${mod}.`));
}

void test('B1: primary with a paired peer mounts capability proxies, while empty peers stays off other-node', async (t) => {
  const emptyPrimary = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' } },
  });
  t.after(() => emptyPrimary.close());

  const emptyModules = await trpcGet(emptyPrimary, 'settings.modules', z.array(moduleEntrySchema));
  const emptyEnabled = await trpcGet(emptyPrimary, 'modules.enabled', z.array(z.string()));
  for (const name of REMOTE_MODULES) {
    const entry = emptyModules.find((item) => item.name === name);
    assert.equal(entry?.status, 'off', name);
    assert.equal(entry?.reason, 'other-node', name);
    assert.equal(entry?.remote, undefined, name);
    assert.equal(emptyEnabled.includes(name), false, name);
  }

  const dbPath = await seedPairedPeer(t);
  const primary = buildServer({
    dbPath,
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' } },
  });
  t.after(() => primary.close());

  const modules = await trpcGet(primary, 'settings.modules', z.array(moduleEntrySchema));
  const enabled = await trpcGet(primary, 'modules.enabled', z.array(z.string()));
  for (const name of REMOTE_MODULES) {
    const entry = modules.find((item) => item.name === name);
    assert.equal(entry?.status, 'on', name);
    assert.equal(entry?.reason, undefined, name);
    assert.equal(entry?.remote, true, name);
    assert.equal(enabled.includes(name), true, name);
  }
});

void test('B2: proxy routers build without run calls or timers and mirror standalone registry.list', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const dbPath = await seedPairedPeer(t);
  const primaryRunCalls: Array<{ cmd: string; args: readonly string[] }> = [];
  const primaryRun: Run = (cmd, args) => {
    primaryRunCalls.push({ cmd, args });
    return Promise.resolve({ stdout: '', stderr: '', code: 1 });
  };
  const sharedConfig = { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' as const } };
  const primary = buildServer({ dbPath, deps: { run: primaryRun }, config: sharedConfig });
  t.after(() => primary.close());

  assert.equal(primaryRunCalls.length, 0);
  mock.timers.tick(60_000);
  assert.equal(primaryRunCalls.length, 0);

  const standalone = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'standalone' } },
  });
  t.after(() => standalone.close());

  const sortByPath = <T extends { path: string }>(items: readonly T[]) =>
    items.filter((item) => isRemoteAction(item.path)).toSorted((a, b) => a.path.localeCompare(b.path));

  const primaryActions = sortByPath(await trpcGet(primary, 'registry.list', z.array(registryEntrySchema)));
  const standaloneActions = sortByPath(await trpcGet(standalone, 'registry.list', z.array(registryEntrySchema)));

  assert.equal(primaryActions.length, standaloneActions.length);
  assert.ok(primaryActions.length > 0);
  assert.deepEqual(primaryActions, standaloneActions);
});
