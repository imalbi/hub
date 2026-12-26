import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import type { BackupState } from './backup.ts';
import { createDeviceSockets } from './auth.ts';
import { emptyConfig } from './config.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { createScheduler } from './scheduler.ts';
import { createSchedulesRouter, FIXED_BACKUP_DESCRIPTION, READONLY_BACKUP_SCHEDULE_ID } from './schedules-router.ts';
import { protectedProcedure, router } from './trpc.ts';
import { openDb } from '../db/index.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';

const LAN = '192.0.2.10';
const tokenSchema = z.object({ token: z.string() });
const envelopeSchema = z.object({ result: z.object({ data: z.unknown() }).optional() });

async function pairDeckDevice(app: ReturnType<typeof buildServer>) {
  const created = await app.inject({
    method: 'POST',
    url: '/trpc/pairing.createCode',
    headers: { 'content-type': 'application/json' },
    payload: {},
  });
  const code = z.object({ code: z.string() }).parse(envelopeSchema.parse(created.json()).result?.data).code;
  const redeemed = await app.inject({
    method: 'POST',
    url: '/trpc/pairing.redeem',
    remoteAddress: LAN,
    headers: { 'content-type': 'application/json' },
    payload: { code, deviceName: 'Phone deck' },
  });
  return tokenSchema.parse(envelopeSchema.parse(redeemed.json()).result?.data).token;
}

void test('A3: schedules reads are protected, writes are owner-only (deck token gets FORBIDDEN)', async (t) => {
  let runs = 0;
  const app = buildServer({
    dbPath: ':memory:',
    config: emptyConfig,
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        demo: router({
          ping: protectedProcedure
            .meta({ label: 'Ping test', description: 'Schedulable test action', schedulable: true })
            .mutation(() => {
              runs++;
              return { ok: true };
            }),
          other: protectedProcedure
            .meta({ label: 'Altra azione', description: 'Non schedulable action' })
            .mutation(() => ({ ok: true })),
        }),
      },
    },
  });
  t.after(() => app.close());

  const deckToken = await pairDeckDevice(app);

  // Anonymous reads and writes are UNAUTHORIZED (401).
  assert.equal((await app.inject({ method: 'GET', url: '/trpc/schedules.list', remoteAddress: LAN })).statusCode, 401);
  assert.equal(
    (await app.inject({ method: 'GET', url: '/trpc/schedules.actions', remoteAddress: LAN })).statusCode,
    401,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/trpc/schedules.create',
        remoteAddress: LAN,
        headers: { 'content-type': 'application/json' },
        payload: { action: 'demo.ping', kind: 'every', everyMinutes: 15 },
      })
    ).statusCode,
    401,
  );

  // Deck device can read list & actions, but gets FORBIDDEN (403) on every write.
  const deckHeaders = { authorization: `Bearer ${deckToken}` };
  assert.equal(
    (await app.inject({ method: 'GET', url: '/trpc/schedules.list', remoteAddress: LAN, headers: deckHeaders }))
      .statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: '/trpc/schedules.actions', remoteAddress: LAN, headers: deckHeaders }))
      .statusCode,
    200,
  );

  for (const [path, payload] of [
    ['schedules.create', { action: 'demo.ping', kind: 'every', everyMinutes: 15 }],
    ['schedules.update', { id: 'missing', enabled: false }],
    ['schedules.delete', { id: 'missing' }],
    ['schedules.runNow', { id: 'missing' }],
  ] as const) {
    const res = await app.inject({
      method: 'POST',
      url: `/trpc/${path}`,
      remoteAddress: LAN,
      headers: { ...deckHeaders, 'content-type': 'application/json' },
      payload,
    });
    assert.equal(res.statusCode, 403, `${path} should be forbidden for deck token`);
  }

  // Owner (loopback) can create, update, runNow, list, delete.
  const createRes = await app.inject({
    method: 'POST',
    url: '/trpc/schedules.create',
    headers: { 'content-type': 'application/json' },
    payload: { action: 'demo.ping', kind: 'daily', time: '23:55' },
  });
  assert.equal(createRes.statusCode, 200);
  const created = z.object({ id: z.string(), action: z.string() }).parse(createRes.json().result.data);
  assert.equal(created.action, 'demo.ping');

  const runRes = await app.inject({
    method: 'POST',
    url: '/trpc/schedules.runNow',
    headers: { 'content-type': 'application/json' },
    payload: { id: created.id },
  });
  assert.equal(runRes.statusCode, 200);
  assert.equal(runs, 1);

  const updateRes = await app.inject({
    method: 'POST',
    url: '/trpc/schedules.update',
    headers: { 'content-type': 'application/json' },
    payload: { id: created.id, enabled: false },
  });
  assert.equal(updateRes.statusCode, 200);
  assert.equal(updateRes.json().result.data.enabled, false);

  const deleteRes = await app.inject({
    method: 'POST',
    url: '/trpc/schedules.delete',
    headers: { 'content-type': 'application/json' },
    payload: { id: created.id },
  });
  assert.equal(deleteRes.statusCode, 200);
});

void test('A3: schedules.actions lists only schedulable actions and create refuses unknown or non-schedulable paths', async (t) => {
  const app = buildServer({
    dbPath: ':memory:',
    config: emptyConfig,
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        demo: router({
          sched: protectedProcedure
            .meta({ label: 'Schedulabile', description: 'Can be scheduled', schedulable: true })
            .mutation(() => null),
          nonSched: protectedProcedure
            .meta({ label: 'Non schedulabile', description: 'Cannot be scheduled' })
            .mutation(() => null),
        }),
      },
    },
  });
  t.after(() => app.close());

  const actionsRes = await app.inject({ method: 'GET', url: '/trpc/schedules.actions' });
  assert.equal(actionsRes.statusCode, 200);
  const actions = z.array(z.object({ path: z.string(), label: z.string() })).parse(actionsRes.json().result.data);
  const paths = actions.map((item) => item.path);

  assert.ok(paths.includes('backup.run'));
  assert.ok(paths.includes('calendar.brief.refresh'));
  assert.ok(paths.includes('demo.sched'));
  assert.ok(!paths.includes('demo.nonSched'));
  assert.ok(!paths.includes('agents.create'));

  for (const badPayload of [
    { action: 'does.notExist', kind: 'daily', time: '08:00' },
    { action: 'demo.nonSched', kind: 'daily', time: '08:00' },
    { action: 'demo.sched', kind: 'every', everyMinutes: 14 },
    { action: 'demo.sched', kind: 'daily', time: '25:00' },
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: '/trpc/schedules.create',
      headers: { 'content-type': 'application/json' },
      payload: badPayload,
    });
    assert.equal(res.statusCode, 400, JSON.stringify(badPayload));
  }
});

void test('A3: schedules.onUpdate pushes live updates when a schedule is created, updated, or deleted', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });

  const scheduler = createScheduler({
    db,
    log: { warn() {}, error() {} },
    invoke: async () => undefined,
  });
  t.after(() => scheduler.close());

  const schedulesRouter = createSchedulesRouter({
    scheduler,
    listSchedulable: () => [{ path: 'demo.sched', label: 'Schedulabile' }],
    // Seeded by its module: the owner cannot schedule it, yet the row must not show its path.
    labelOf: (path) => ({ 'demo.seeded': 'Pulizia dei file' })[path],
  });

  const caller = schedulesRouter.createCaller({
    db,
    run: createFakeDesktop(),
    jobs,
    config: emptyConfig,
    files,
    sockets: createDeviceSockets(),
    client: { kind: 'loopback' },
    remoteAddress: '127.0.0.1',
    restart: () => false,
  });

  const subscription = (await caller.onUpdate())[Symbol.asyncIterator]();
  t.after(async () => {
    await subscription.return?.();
  });

  const initial = await subscription.next();
  assert.deepEqual(initial.value, []);

  const afterCreatePromise = subscription.next();
  const created = await caller.create({ action: 'demo.sched', kind: 'daily', time: '08:00' });
  const afterCreate = await afterCreatePromise;
  assert.equal(afterCreate.value?.length, 1);
  assert.equal(afterCreate.value?.[0]?.id, created.id);

  const afterUpdatePromise = subscription.next();
  await caller.update({ id: created.id, enabled: false });
  const afterUpdate = await afterUpdatePromise;
  assert.equal(afterUpdate.value?.[0]?.enabled, false);

  const afterDeletePromise = subscription.next();
  await caller.delete({ id: created.id });
  const afterDelete = await afterDeletePromise;
  assert.deepEqual(afterDelete.value, []);

  scheduler.seed('demo.seeded', { kind: 'daily', time: '04:23' });
  assert.deepEqual(
    (await caller.list()).map(({ action, label }) => [action, label]),
    [['demo.seeded', 'Pulizia dei file']],
  );
});

void test('A4: seedSchedule inserts once and preserves owner edits', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());

  const scheduler = createScheduler({
    db,
    log: { warn() {}, error() {} },
    invoke: async () => undefined,
  });
  t.after(() => scheduler.close());

  scheduler.seed('lavoro.mailCheck.run', { kind: 'every', minutes: 30 });
  const [initial] = scheduler.list();
  assert.ok(initial);
  assert.equal(initial.action, 'lavoro.mailCheck.run');
  assert.equal(initial.everyMinutes, 30);

  scheduler.update({ id: initial.id, enabled: false, everyMinutes: 45 });
  // Second seed must not overwrite or duplicate an existing row for that action.
  scheduler.seed('lavoro.mailCheck.run', { kind: 'every', minutes: 30 });
  const afterReseed = scheduler.list();
  assert.equal(afterReseed.length, 1);
  assert.equal(afterReseed[0]?.enabled, false);
  assert.equal(afterReseed[0]?.everyMinutes, 45);
});

void test('A4: schedules.list includes read-only auto-backup row and refuses editing or deleting it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-sched-backup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const app = buildServer({
    dbPath: join(dir, 'hub.db'),
    autoBackup: true,
    config: { ...emptyConfig, backup: { ...emptyConfig.backup, dir: join(dir, 'backups') } },
    deps: { run: createFakeDesktop() },
  });
  t.after(() => app.close());

  const res = await app.inject({ method: 'GET', url: '/trpc/schedules.list' });
  assert.equal(res.statusCode, 200);
  const rows = z
    .array(
      z.object({
        id: z.string(),
        action: z.string(),
        readonly: z.boolean(),
        description: z.string().nullable(),
        lastRunAt: z.number().nullable(),
        lastOutcome: z.enum(['ok', 'failed', 'skipped']).nullable(),
      }),
    )
    .parse(res.json().result.data);

  const backupRow = rows.find((row) => row.id === READONLY_BACKUP_SCHEDULE_ID);
  assert.ok(backupRow, 'expected fixed backup schedule row');
  assert.equal(backupRow.action, 'backup.run');
  assert.equal(backupRow.readonly, true);
  assert.equal(backupRow.description, FIXED_BACKUP_DESCRIPTION);
  assert.equal(backupRow.lastOutcome, 'ok');
  assert.equal(typeof backupRow.lastRunAt, 'number');

  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/trpc/schedules.update',
        headers: { 'content-type': 'application/json' },
        payload: { id: READONLY_BACKUP_SCHEDULE_ID, enabled: false },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/trpc/schedules.delete',
        headers: { 'content-type': 'application/json' },
        payload: { id: READONLY_BACKUP_SCHEDULE_ID },
      })
    ).statusCode,
    403,
  );
});

void test('188 A: fixed backup row maps backupState ok, failed, never, and off', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });

  const scheduler = createScheduler({
    db,
    log: { warn() {}, error() {} },
    invoke: async () => undefined,
  });
  t.after(() => scheduler.close());

  let currentState: BackupState = { status: 'never' };
  const schedulesRouter = createSchedulesRouter({
    scheduler,
    listSchedulable: () => [],
    hasAutoBackup: () => true,
    backupState: async () => currentState,
  });

  const caller = schedulesRouter.createCaller({
    db,
    run: createFakeDesktop(),
    jobs,
    config: emptyConfig,
    files,
    sockets: createDeviceSockets(),
    client: { kind: 'loopback' },
    remoteAddress: '127.0.0.1',
    restart: () => false,
  });

  const readBackupRow = async () => {
    const rows = await caller.list();
    const row = rows.find((item) => item.id === READONLY_BACKUP_SCHEDULE_ID);
    assert.ok(row, 'expected fixed backup row');
    return row;
  };

  assert.equal((await readBackupRow()).lastOutcome, null);
  assert.equal((await readBackupRow()).lastRunAt, null);
  assert.equal((await readBackupRow()).lastMessage, null);

  currentState = { status: 'off' };
  assert.equal((await readBackupRow()).lastOutcome, null);
  assert.equal((await readBackupRow()).lastRunAt, null);

  const okAt = Date.UTC(2026, 4, 6, 8, 15, 0, 0);
  currentState = { status: 'ok', at: okAt, date: '2026-05-06', copies: 1, bytes: 1024 };
  const okRow = await readBackupRow();
  assert.equal(okRow.lastOutcome, 'ok');
  assert.equal(okRow.lastRunAt, okAt);
  assert.equal(okRow.lastMessage, null);

  currentState = { status: 'failed', error: 'Copia non riuscita' };
  const failedRow = await readBackupRow();
  assert.equal(failedRow.lastOutcome, 'failed');
  assert.equal(failedRow.lastRunAt, null);
  assert.equal(failedRow.lastMessage, 'Copia non riuscita');
});
