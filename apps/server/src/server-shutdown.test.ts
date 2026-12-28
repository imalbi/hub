import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { get, request } from 'node:http';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { emptyConfig } from './core/config.ts';
import { RESTART_EXIT_CODE } from './core/settings-router.ts';
import { createShutdown } from './core/shutdown.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';
const TIMEOUT = { timeout: 30_000 };

/** A listening server wired to the shutdown the way `index.ts` wires it, with one open subscription. */
async function listening(t: TestContext, options: Omit<Parameters<typeof buildServer>[0], 'deps'>) {
  let exited: (code: number) => void = () => {};
  const exit = new Promise<number>((resolve) => {
    exited = resolve;
  });
  t.mock.method(process, 'exit', (code: number) => exited(code));
  const app = buildServer({
    ...options,
    deps: { run: createFakeDesktop(), buildId: 'test-build', exit: (code) => shutdown(code) },
  });
  const shutdown = createShutdown(
    () => app.close(),
    (error) => assert.fail(String(error)),
  );
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');

  const stream = get({
    host: '127.0.0.1',
    port: address.port,
    path: '/trpc/pomodoro.onState',
    headers: { accept: 'text/event-stream' },
  });
  stream.on('error', () => {});
  await new Promise<void>((resolve, reject) => {
    stream.once('error', reject);
    stream.once('response', (res) => {
      assert.equal(res.statusCode, 200);
      res.on('error', () => {});
      res.once('data', () => resolve());
    });
  });

  /** Fails after 2 s, then lets the close finish so the 15 s deadline never outlives the mocked `process.exit`. */
  const exitCode = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        exit,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Still open 2 s after the shutdown was asked')), 2000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      stream.destroy();
      await exit;
    }
  };
  return { app, port: address.port, shutdown, exitCode };
}

void test('an open subscription does not hold the exit, which keeps the asked code', TIMEOUT, async (t) => {
  const server = await listening(t, { dbPath: ':memory:' });
  server.shutdown(RESTART_EXIT_CODE);
  assert.equal(await server.exitCode(), RESTART_EXIT_CODE);
});

void test('the restore answer arrives whole, then the server closes', TIMEOUT, async (t) => {
  const pair = await startNodePairFixture(t);
  await pair.stopSecondary();
  await pair.stopPrimary();
  const token = (await readFile(join(pair.dir, 'node.token'), 'utf8')).trim();
  const server = await listening(t, {
    dbPath: pair.primaryDb,
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' } },
  });
  const authorization = `Bearer ${token}`;
  const archive = (await server.app.inject({ url: '/node/backup/latest', headers: { authorization } })).rawPayload;

  const answer = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: server.port,
      method: 'POST',
      path: '/node/backup/restore',
      headers: { authorization, 'content-type': 'application/octet-stream', 'content-length': archive.length },
    });
    req.on('error', reject);
    req.on('response', (res) => {
      void buffer(res).then((body) => resolve({ status: res.statusCode, body: body.toString('utf8') }), reject);
    });
    req.end(archive);
  });
  assert.equal(answer.status, 200);
  const parsed: unknown = JSON.parse(answer.body);
  assert.ok(parsed && typeof parsed === 'object' && 'ok' in parsed && parsed.ok === true);
  assert.equal(await server.exitCode(), RESTART_EXIT_CODE);
});
