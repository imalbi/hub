import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { openDb } from '../db/index.ts';
import type { Run, StreamSpawn } from './exec.ts';
import { createJobRunner } from './jobs.ts';
import { createCatalogService } from './catalog.ts';

const DEPLOY = { bin: 'pnpm', args: ['--dir', '/hub', 'server:deploy', '--apply'] };

async function setup(t: TestContext, dirtyRepo: 'hub' | 'local' | null) {
  const dir = await mkdtemp(join(tmpdir(), 'hub-catalog-deploy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hubDir = join(dir, 'hub');
  const localRepo = join(hubDir, 'modules.local'); // guard-private: allow Repository-local module directory
  await mkdir(localRepo, { recursive: true });
  const db = openDb(':memory:');
  const spawned: Array<{ bin: string; args: string[]; end: (code: number | null) => void }> = [];
  const spawn: StreamSpawn = (bin, args, _line, end) => {
    spawned.push({ bin, args, end });
    return { kill: () => end(null) };
  };
  const jobs = createJobRunner(db, spawn, 2);
  const run: Run = async (bin, args) => {
    if (bin !== 'git') return { stdout: '', stderr: '', code: 1 };
    if (args.includes('clone')) {
      const target = args.at(-1) ?? '';
      await mkdir(join(target, 'modules', 'demo'), { recursive: true });
      await writeFile(
        join(target, 'hub-catalog.json'),
        JSON.stringify({
          version: 1,
          name: 'Catalog Demo',
          description: 'Demo catalog',
          modules: [{ name: 'demo', title: 'Demo', description: 'Demo', version: '1.0.0', path: 'modules/demo' }],
        }),
      );
      await writeFile(join(target, 'modules', 'demo', 'server.ts'), 'export default {};\n');
      return { stdout: '', stderr: '', code: 0 };
    }
    if (args.includes('status')) {
      const repo = args[args.indexOf('-C') + 1];
      return {
        stdout:
          repo === (dirtyRepo === 'hub' ? hubDir : dirtyRepo === 'local' ? localRepo : null) ? ' M file.ts\n' : '',
        stderr: '',
        code: 0,
      };
    }
    if (args.includes('rev-parse')) return { stdout: 'a'.repeat(40) + '\n', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: 0 };
  };
  let restarts = 0;
  const catalog = createCatalogService({
    db,
    run,
    jobs,
    reposDir: join(dir, 'repos'),
    installedDir: join(dir, 'installed'),
    localDir: join(dir, 'local'),
    buildCommand: { bin: 'fake-build', args: [] },
    onRestart: () => {
      restarts += 1;
    },
    deploy: { command: DEPLOY, cleanRepos: [hubDir, localRepo] },
  });
  t.after(() => {
    catalog.close();
    jobs.close();
    db.$client.close();
  });
  const source = await catalog.addSource({ url: 'https://example.com/org/repo.git' });
  return { catalog, jobs, spawned, source, restarts: () => restarts };
}

void test('C2: a clean tree builds, deploys with the exact argv, then restarts', async (t) => {
  const { catalog, spawned, source, restarts } = await setup(t, null);
  const result = await catalog.installModule({ sourceId: source.id, name: 'demo' });
  assert.equal(result.deploy, 'started');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]?.bin, 'fake-build');
  spawned[0]?.end(0);
  await sleep(30);
  assert.equal(spawned.length, 2);
  assert.deepEqual({ bin: spawned[1]?.bin, args: spawned[1]?.args }, DEPLOY);
  assert.equal(restarts(), 0);
  spawned[1]?.end(0);
  await sleep(30);
  assert.equal(restarts(), 1);
  assert.equal((await catalog.state()).pendingApply, false);
});

void test('C2: a dirty hub or local tree skips the deploy and leaves it to the owner', async (t) => {
  for (const dirty of ['hub', 'local'] as const) {
    const { catalog, jobs, spawned, source, restarts } = await setup(t, dirty);
    const result = await catalog.installModule({ sourceId: source.id, name: 'demo' });
    assert.equal(result.deploy, 'skipped');
    await sleep(30);
    assert.equal(spawned.length, 0);
    assert.equal(restarts(), 0);
    const job = jobs.list().find((item) => item.action === 'catalog.deploy');
    assert.equal(job?.status, 'cancelled');
    assert.ok(jobs.output(job?.id ?? '').some((line) => line.message === 'Da portare sul servrino con un deploy'));
    assert.equal((await catalog.state()).pendingApply, true);
  }
});

void test('C2: a failed deploy is reported failed and the PC does not restart', async (t) => {
  const { catalog, jobs, spawned, source, restarts } = await setup(t, null);
  await catalog.installModule({ sourceId: source.id, name: 'demo' });
  spawned[0]?.end(0);
  await sleep(30);
  spawned[1]?.end(1);
  await sleep(30);
  assert.equal(jobs.list().find((item) => item.action === 'catalog.deploy')?.status, 'failed');
  assert.equal(restarts(), 0);
  // The change is not live anywhere yet: the Catalogo must keep saying so.
  assert.equal((await catalog.state()).pendingApply, true);
});
