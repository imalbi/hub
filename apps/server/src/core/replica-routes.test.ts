import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { buffer } from 'node:stream/consumers';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { startNodePairFixture } from '../testing/node-pair-fixture.ts';
import { emptyConfig } from './config.ts';
import { manifestDigest, replicaManifestSchema } from './replica-archive.ts';
import { restorePendingDirPath, restorePendingPartialDirPath } from './replica-boot.ts';
import { RESTART_EXIT_CODE } from './settings-router.ts';

process.env.NODE_ENV = 'test';
const TIMEOUT = { timeout: 20_000 };

/** A real primary with a paired node token, its current archive and the digest of what the archive holds. */
async function setup(t: TestContext) {
  const pair = await startNodePairFixture(t);
  // The pair's secondary would write its own things on the primary, so both of its servers go.
  await pair.stopSecondary();
  await pair.stopPrimary();
  const token = (await readFile(join(pair.dir, 'node.token'), 'utf8')).trim();
  const exits: number[] = [];
  const app = buildServer({
    dbPath: pair.primaryDb,
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' } },
    deps: { run: createFakeDesktop(), buildId: 'test-build', exit: (code) => void exits.push(code) },
  });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const auth = { authorization: `Bearer ${token}` };
  const manifest = replicaManifestSchema.parse(
    (await app.inject({ url: '/node/backup/manifest', headers: auth })).json(),
  );
  const archive = (await app.inject({ url: '/node/backup/latest', headers: auth })).rawPayload;
  const headers = (base?: string) => ({
    ...auth,
    'content-type': 'application/octet-stream',
    ...(base !== undefined && { 'x-hub-merge-base': base }),
  });
  const restore = (base?: string) =>
    app.inject({ method: 'POST', url: '/node/backup/restore', headers: headers(base), payload: archive });
  const write = async () => {
    const res = await app.inject({ method: 'POST', url: '/trpc/agents.create', payload: { name: 'late-writer' } });
    assert.equal(res.statusCode, 200);
  };
  const nothingStaged = () => {
    assert.equal(existsSync(restorePendingDirPath(pair.primaryDb)), false);
    assert.equal(existsSync(restorePendingPartialDirPath(pair.primaryDb)), false);
    assert.deepEqual(exits, []);
  };
  return {
    app,
    port: address.port,
    primaryDb: pair.primaryDb,
    base: manifestDigest(manifest),
    archive,
    headers,
    restore,
    write,
    exits,
    nothingStaged,
  };
}

void test('restore built on the present data is accepted', TIMEOUT, async (t) => {
  const s = await setup(t);
  const res = await s.restore(s.base);
  assert.equal(res.statusCode, 200);
  assert.equal(existsSync(restorePendingDirPath(s.primaryDb)), true);
  assert.deepEqual(s.exits, [RESTART_EXIT_CODE]);
});

void test('restore built on older data is refused and leaves nothing', TIMEOUT, async (t) => {
  const s = await setup(t);
  await s.write();
  assert.equal((await s.restore(s.base)).statusCode, 409);
  s.nothingStaged();
});

for (const [title, value] of [
  ['empty', ''],
  ['text', 'yesterday'],
  ['too long', 'a'.repeat(500)],
] as const) {
  void test(`a malformed merge base is a 400: ${title}`, TIMEOUT, async (t) => {
    const s = await setup(t);
    assert.equal((await s.restore(value)).statusCode, 400);
    s.nothingStaged();
  });
}

void test('a write while the archive is still arriving refuses the restore', TIMEOUT, async (t) => {
  const s = await setup(t);
  const req = request({
    host: '127.0.0.1',
    port: s.port,
    method: 'POST',
    path: '/node/backup/restore',
    headers: { ...s.headers(s.base), 'content-length': s.archive.length },
  });
  t.after(() => req.destroy());
  const status = new Promise<number>((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => void buffer(res).then(() => resolve(res.statusCode ?? 0), reject));
  });
  req.write(s.archive.subarray(0, 64));
  // The partial folder says the server is staging: a check made only on arrival has already passed.
  while (!existsSync(restorePendingPartialDirPath(s.primaryDb))) await flush();
  await s.write();
  req.end(s.archive.subarray(64));
  assert.equal(await status, 409);
  s.nothingStaged();
});
