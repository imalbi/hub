import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { TEST_NOW } from '../testing/test-clock.ts';
import { emptyConfig } from './config.ts';
import { openDb } from '../db/index.ts';
import { createDeviceSockets } from './auth.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { createBackup, createBackupRouter, localDate, planPrune, startDailyCheck } from './backup.ts';

process.env.NODE_ENV = 'test';

const envelope = z.object({
  result: z.object({ data: z.unknown().optional() }).optional(),
  error: z.object({ data: z.object({ code: z.string() }) }).optional(),
});
const stateSchema = z.object({
  status: z.string(),
  error: z.string().optional(),
  date: z.string().optional(),
  copies: z.number().optional(),
});
const today = localDate(TEST_NOW);

async function setup(t: TestContext, backup: { dir?: string } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: TEST_NOW });
  const root = await mkdtemp(join(tmpdir(), 'hub-backup-'));
  const dbPath = join(root, 'hub.db');
  const app = buildServer({
    dbPath,
    exampleModules: true,
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, backup: { ...emptyConfig.backup, enabled: true, ...backup } },
    isLoopback: (peer) => peer.headers['x-test-remote'] !== 'yes',
  });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const call = async (
    method: 'GET' | 'POST',
    path: string,
    init: { token?: string; remote?: boolean; input?: unknown } = {},
  ) => {
    const res = await app.inject({
      method,
      url: `/trpc/${path}`,
      headers: {
        'content-type': 'application/json',
        ...(init.token && { authorization: `Bearer ${init.token}` }),
        ...(init.remote && { 'x-test-remote': 'yes' }),
      },
      payload: method === 'POST' ? JSON.stringify(init.input ?? {}) : undefined,
    });
    const body = envelope.parse(res.json());
    return { data: body.result?.data, code: body.error?.data.code };
  };
  return { root, dbPath, dir: backup.dir ?? join(root, 'backups'), call };
}

const agentNames = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare('select name from agents order by id')
      .all()
      .map((row) => String(row.name));
  } finally {
    db.close();
  }
};

void test('a run copies the core and a module database; later writes stay out, the live one keeps writing', async (t) => {
  const { root, dir, call } = await setup(t);
  await call('POST', 'agents.create', { input: { name: 'before' } });
  // Test-only second handle on the example module's file, to give it a row to find in the copy.
  const own = new DatabaseSync(join(root, 'modules', 'hello.db'));
  own.exec("create table probe (x text); insert into probe values ('kept')");
  own.close();

  const run = stateSchema.parse((await call('POST', 'backup.run')).data);
  assert.equal(run.status, 'ok');
  assert.deepEqual(agentNames(join(dir, today, 'hub.db')), ['before']);
  const copy = new DatabaseSync(join(dir, today, 'modules', 'hello.db'), { readOnly: true });
  assert.deepEqual(
    copy
      .prepare('select x from probe')
      .all()
      .map((row) => row.x),
    ['kept'],
  );
  copy.close();

  assert.equal((await call('POST', 'agents.create', { input: { name: 'after' } })).code, undefined);
  assert.deepEqual(agentNames(join(dir, today, 'hub.db')), ['before']);
  assert.deepEqual(agentNames(join(root, 'hub.db')), ['before', 'after']);

  // A second run the same day replaces the folder and leaves no partial one.
  await call('POST', 'backup.run');
  assert.deepEqual(await readdir(dir), [today]);
  assert.deepEqual(agentNames(join(dir, today, 'hub.db')), ['before', 'after']);
  const state = stateSchema.parse((await call('GET', 'backup.state')).data);
  assert.deepEqual([state.status, state.date, state.copies], ['ok', today, 1]);
});

void test('GFS prune keeps 7 daily backups and the newest backup of each of the last 4 ISO weeks across month boundaries', () => {
  const names = [
    '2026-12-08', // Tue W50 - daily 1, week 1
    '2026-12-07', // Mon W50 - daily 2
    '2026-12-06', // Sun W49 - daily 3, week 2
    '2026-12-05', // Sat W49 - daily 4
    '2026-12-04', // Fri W49 - daily 5
    '2026-12-03', // Thu W49 - daily 6
    '2026-12-02', // Wed W49 - daily 7
    '2026-12-01', // Tue W49 - prune
    '2026-11-30', // Mon W49 - prune
    '2026-11-29', // Sun W48 - keep (week 3)
    '2026-11-28', // Sat W48 - prune
    '2026-11-23', // Mon W48 - prune
    '2026-11-22', // Sun W47 - keep (week 4)
    '2026-11-16', // Mon W47 - prune
    '2026-11-15', // Sun W46 - prune
  ];
  assert.deepEqual(planPrune(names), [
    '2026-12-01',
    '2026-11-30',
    '2026-11-28',
    '2026-11-23',
    '2026-11-16',
    '2026-11-15',
  ]);
  assert.deepEqual(planPrune(['2026-11-01']), []);
});

void test('GFS prune groups ISO weeks accurately across year boundaries (week 52/53 into week 1)', () => {
  // 2026-12-31 (Thu) and 2027-01-03 (Sun) share ISO week 2026-W53; 2027-01-04 (Mon) starts 2027-W01.
  assert.deepEqual(planPrune(['2027-01-04', '2027-01-03', '2026-12-31', '2026-12-27'], { daily: 1, weekly: 2 }), [
    '2026-12-31',
    '2026-12-27',
  ]);
  // 2025-12-28 (Sun) is 2025-W52; 2025-12-31 (Wed) and 2026-01-02 (Fri) share ISO week 2026-W01.
  assert.deepEqual(planPrune(['2026-01-02', '2025-12-31', '2025-12-28', '2025-12-21'], { daily: 1, weekly: 2 }), [
    '2025-12-31',
    '2025-12-21',
  ]);
});

void test('GFS prune keeps the last 7 days with backups regardless of calendar gaps', () => {
  const sparse = [
    '2026-11-08',
    '2026-11-01',
    '2026-10-25',
    '2026-10-18',
    '2026-10-12',
    '2026-10-07',
    '2026-10-03',
    '2026-10-01',
  ];
  assert.deepEqual(planPrune(sparse), ['2026-10-01']);
});

void test('GFS prune never produces duplicates and never touches non-date or invalid-date folders', () => {
  const input = [
    '2026-11-03',
    '2026-11-03',
    'notes',
    '2026-11-03.partial',
    '2026-11-03.previous',
    '2026-02-30',
    '2026-11-02',
    '2026-11-01',
    '2026-11-01',
  ];
  const pruned = planPrune(input, { daily: 1, weekly: 1 });
  assert.deepEqual(pruned, ['2026-11-02', '2026-11-01']);
  assert.equal(new Set(pruned).size, pruned.length);
});

void test('prune never removes the newest backup or today even under zero retention', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: TEST_NOW });
  assert.equal(planPrune(['2026-11-01']).includes('2026-11-01'), false);
  const root = await mkdtemp(join(tmpdir(), 'hub-backup-today-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = new DatabaseSync(':memory:');
  t.after(() => core.close());
  const dir = join(root, 'backups');
  await mkdir(join(dir, '2026-01-01'), { recursive: true });
  const service = createBackup({
    dbPath: join(root, 'hub.db'),
    core,
    dir,
    retention: { daily: 0, weekly: 0 },
  });
  assert.equal((await service.run()).status, 'ok');
  assert.deepEqual(await readdir(dir), [today]);
});

void test('a failed copy keeps older copies, leaves no partial and answers a fixed sentence', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: TEST_NOW });
  const root = await mkdtemp(join(tmpdir(), 'hub-backup-fail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = new DatabaseSync(':memory:');
  t.after(() => core.close());
  const dir = join(root, 'backups');
  await mkdir(join(dir, '2026-01-01'), { recursive: true });
  const service = createBackup({ dbPath: join(root, 'hub.db'), core, dir, retention: { daily: 1, weekly: 0 } });
  // A file where the dated folder's parent must be: the copy cannot start.
  const blocked = join(root, 'blocked');
  await writeFile(blocked, 'x');
  const failing = createBackup({ dbPath: join(root, 'hub.db'), core, dir: blocked });
  const failed = await failing.run();
  assert.deepEqual(failed, { status: 'failed', error: 'Copia non riuscita' });
  assert.doesNotMatch(JSON.stringify(await failing.state()), /\//);
  // Pruning never runs before a copy: a failure leaves the old one in place, a success trims it.
  assert.deepEqual(await readdir(dir), ['2026-01-01']);
  const bad = createBackup({ dbPath: join(root, 'hub.db'), core, dir, retention: { daily: 1, weekly: 0 } });
  bad.add('gone', new DatabaseSync(':memory:'));
  const closed = new DatabaseSync(':memory:');
  closed.close();
  bad.add('closed', closed);
  assert.equal((await bad.run()).status, 'failed');
  assert.deepEqual(await readdir(dir), ['2026-01-01']);
  assert.equal((await service.run()).status, 'ok');
  assert.deepEqual(await readdir(dir), [today]);
});

void test('the daily check copies at start, not again within the day, and again after midnight', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-backup-clock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = new DatabaseSync(':memory:');
  t.after(() => core.close());
  let at = new Date(2026, 10, 16, 22, 30);
  const service = createBackup({ dbPath: join(root, 'hub.db'), core, now: () => at });
  let tick = () => Promise.resolve();
  let stopped = false;
  const { started, stop } = startDailyCheck(service, (task) => {
    tick = task;
    return () => void (stopped = true);
  });
  await started;
  const listing = () => readdir(join(root, 'backups'));
  assert.deepEqual(await listing(), ['2026-11-16']);
  const firstCopy = await stat(join(root, 'backups', '2026-11-16', 'hub.db'));
  at = new Date(2026, 10, 16, 23, 30);
  await tick();
  assert.deepEqual(await listing(), ['2026-11-16']);
  assert.equal((await stat(join(root, 'backups', '2026-11-16', 'hub.db'))).mtimeMs, firstCopy.mtimeMs);
  at = new Date(2026, 10, 17, 0, 30);
  await tick();
  assert.deepEqual(await listing(), ['2026-11-16', '2026-11-17']);
  stop();
  assert.equal(stopped, true);
});

void test('only the PC or an agent reaches backup; a paired device and an anonymous peer do not', async (t) => {
  const { call } = await setup(t);
  const code = z.object({ code: z.string() }).parse((await call('POST', 'pairing.createCode')).data).code;
  const device = z
    .object({ token: z.string() })
    .parse((await call('POST', 'pairing.redeem', { input: { code, deviceName: 'Phone' }, remote: true })).data).token;
  for (const [method, path] of [
    ['GET', 'backup.state'],
    ['POST', 'backup.run'],
  ] as const) {
    assert.equal((await call(method, path, { remote: true, token: device })).code, 'FORBIDDEN', `${path} device`);
    assert.equal((await call(method, path, { remote: true })).code, 'UNAUTHORIZED', `${path} anonymous`);
    assert.equal((await call(method, path)).code, undefined, `${path} loopback`);
  }
});

void test('a copy that did not work answers an error, never 200, and the row still says so', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-backup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const blocked = join(root, 'blocked');
  await writeFile(blocked, 'x');
  const { call } = await setup(t, { dir: blocked });
  assert.equal((await call('POST', 'backup.run')).code, 'INTERNAL_SERVER_ERROR');
  assert.equal(stateSchema.parse((await call('GET', 'backup.state')).data).status, 'failed');
});

void test('an agent token passes backup through the router', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const caller = createBackupRouter(createBackup({ dbPath: ':memory:' })).createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'agent', agentId: 1, name: 'Test' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });
  assert.deepEqual(await caller.state(), { status: 'off' });
  await assert.rejects(caller.run(), { code: 'PRECONDITION_FAILED' });
});

void test('with an in-memory database nothing is written and the state says it is off', async (t) => {
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
  t.after(() => app.close());
  const run = await app.inject({ method: 'POST', url: '/trpc/backup.run', payload: {} });
  assert.equal(run.statusCode, 412);
  const state = await app.inject({ method: 'GET', url: '/trpc/backup.state' });
  assert.deepEqual(state.json().result.data, { status: 'off' });
});

void test('closing the server during the start copy lets it finish before any database closes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: TEST_NOW });
  const root = await mkdtemp(join(tmpdir(), 'hub-backup-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = buildServer({
    dbPath: join(root, 'hub.db'),
    exampleModules: true,
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, backup: { ...emptyConfig.backup, enabled: true } },
    autoBackup: true,
  });
  await app.ready();
  // Regression: module databases closed in the plugin scope before the root hook waited for the copy.
  await app.close();
  assert.deepEqual(await readdir(join(root, 'backups')), [today]);
  assert.ok((await readdir(join(root, 'backups', today, 'modules'))).includes('hello.db'));
});
