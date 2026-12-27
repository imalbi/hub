import { strict as assert } from 'node:assert';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase, openDb } from '../db/index.ts';
import type { StreamSpawn } from './exec.ts';
import { createJobRunner } from './jobs.ts';

void test('process and tracked checkpoints survive interruption without an orderly close', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const directory = mkdtempSync(join(tmpdir(), 'hub-jobs-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.db');
  const db = openDb(path);
  let processLine: Parameters<StreamSpawn>[2] | undefined;
  const runner = createJobRunner(
    db,
    (_bin, _args, line) => {
      processLine = line;
      return { kill() {} };
    },
    1,
  );
  const id = runner.start('fixture.process', 'fake', []);
  const tracked = runner.track('fixture.tracked');
  processLine?.('process evidence', 'stderr');
  tracked.log('tracked evidence');
  const expected = [runner.output(id), runner.output(tracked.id)];
  t.mock.timers.tick(1000);
  processLine?.('not checkpointed', 'stdout');
  tracked.log('not checkpointed');
  // Contain the dead fixture's timers without flushing its in-memory output.
  t.mock.timers.reset();
  db.$client.close();
  const reopened = openDb(path);
  const recovered = createJobRunner(
    reopened,
    () => {
      throw new Error('Unexpected spawn');
    },
    1,
  );
  t.after(() => {
    recovered.close();
    reopened.$client.close();
  });
  for (const [index, jobId] of [id, tracked.id].entries()) {
    assert.deepEqual(recovered.output(jobId), expected[index]);
    assert.equal(recovered.list().find((job) => job.id === jobId)?.status, 'cancelled');
    assert.equal(recovered.list().find((job) => job.id === jobId)?.endReason, 'process_interrupted');
  }
});

void test('checkpoints coalesce bursts, skip idle intervals and flush once before finish or close', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const db = openDb(':memory:');
  const runner = createJobRunner(db, () => ({ kill() {} }), 1);
  t.after(() => {
    runner.close();
    if (db.$client.isOpen) db.$client.close();
  });
  db.$client.exec(
    'CREATE TABLE writes (id TEXT); CREATE TRIGGER count_writes AFTER UPDATE ON jobs BEGIN INSERT INTO writes VALUES (new.id); END',
  );
  const count = () => Number(db.$client.prepare('SELECT count(*) AS n FROM writes').get()?.n);
  const job = runner.track('fixture.burst');
  t.mock.timers.tick(5000);
  assert.equal(count(), 0);
  for (let index = 0; index < 600; index++) job.log(String(index));
  t.mock.timers.tick(999);
  assert.equal(count(), 0);
  t.mock.timers.tick(1);
  assert.equal(count(), 1);
  assert.equal(runner.output(job.id).length, 500);
  t.mock.timers.tick(5000);
  assert.equal(count(), 1);
  job.log('final');
  job.finish('completed', 0);
  assert.equal(count(), 2);
  job.finish('failed');
  job.log('late');
  t.mock.timers.tick(2000);
  assert.equal(count(), 2);
  assert.equal(runner.output(job.id).at(-1)?.message, 'final');
  let cancelled = 0;
  const closing = runner.track('fixture.close', {
    onCancel() {
      cancelled++;
      closing.finish('cancelled');
    },
  });
  closing.log('shutdown evidence');
  runner.close();
  runner.close();
  assert.equal(cancelled, 1);
  const saved = count();
  db.$client.close();
  t.mock.timers.tick(5000);
  // Reopen is unnecessary: any surviving timer would throw against the closed handle.
  assert.equal(saved, 3);
});

void test('all termination paths keep statuses and accurate nullable reasons', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const db = openDb(':memory:');
  const processes: { end: Parameters<StreamSpawn>[3]; killed: boolean }[] = [];
  const runner = createJobRunner(
    db,
    (_bin, _args, _line, end) => {
      const child = { end, killed: false };
      processes.push(child);
      return {
        kill() {
          child.killed = true;
          end(null);
        },
      };
    },
    1,
  );
  t.after(() => {
    runner.close();
    db.$client.close();
  });
  const completed = runner.start('fixture.completed', 'fake', []);
  processes.at(-1)?.end(0);
  const failed = runner.start('fixture.failed', 'fake', []);
  processes.at(-1)?.end(3);
  const timeout = runner.start('fixture.timeout', 'fake', [], 50);
  t.mock.timers.tick(50);
  const cancelled = runner.start('fixture.cancelled', 'fake', []);
  const queued = runner.start('fixture.queued', 'fake', []);
  assert.equal(runner.cancel(queued), true);
  assert.equal(runner.cancel(cancelled), true);
  assert.equal(runner.cancel(cancelled), false);
  const shutdown = runner.start('fixture.shutdown', 'fake', []);
  const shutdownQueued = runner.start('fixture.shutdown-queued', 'fake', []);
  const tracked = runner.track('fixture.tracked-cancel');
  runner.cancel(tracked.id);
  runner.close();
  for (const [id, status, exitCode, endReason] of [
    [completed, 'completed', 0, null],
    [failed, 'failed', 3, null],
    [timeout, 'timeout', null, null],
    [cancelled, 'cancelled', null, 'user_cancel'],
    [queued, 'cancelled', null, 'user_cancel'],
    [shutdown, 'cancelled', null, 'server_shutdown'],
    [shutdownQueued, 'cancelled', null, 'server_shutdown'],
    [tracked.id, 'cancelled', null, 'user_cancel'],
  ]) {
    const row = runner.list().find((job) => job.id === id);
    assert.equal(row?.status, status);
    assert.equal(row?.exitCode, exitCode);
    assert.equal(row?.endReason, endReason);
    assert.equal('output' in (row ?? {}), false);
  }
});

void test('updates expose additive cancellation metadata without output', async (t) => {
  const db = openDb(':memory:');
  const runner = createJobRunner(db, () => ({ kill() {} }), 1);
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    runner.close();
    db.$client.close();
  });
  const job = runner.track('fixture.updates');
  const updates = runner.updates(controller.signal);
  assert.equal((await updates.next()).value?.[0]?.endReason, null);
  const next = updates.next();
  runner.cancel(job.id);
  const changed = (await next).value?.[0];
  assert.equal(changed?.endReason, 'user_cancel');
  assert.equal('output' in (changed ?? {}), false);
  await updates.return(undefined);
});

void test('persisted tails cap JSON bytes and lines without changing the live evidence', (t) => {
  const db = openDb(':memory:');
  const runner = createJobRunner(db, () => ({ kill() {} }), 1);
  t.after(() => {
    runner.close();
    db.$client.close();
  });
  const messages = [
    Array.from({ length: 80 }, (_, index) => String(index)),
    ['older evidence', '🙂é"\\\n'.repeat(20_000) + 'newest evidence'],
    Array.from({ length: 50 }, (_, index) => `${index}:` + '文'.repeat(1000)),
  ];
  for (const lines of messages) {
    const job = runner.track('fixture.bounded');
    for (const line of lines) job.log(line, 'stderr');
    const live = runner.output(job.id);
    job.finish('completed');
    const raw = db.$client.prepare('SELECT output FROM jobs WHERE id = ?').get(job.id)?.output;
    assert.equal(typeof raw, 'string');
    assert.ok(Buffer.byteLength(String(raw)) <= 65536);
    const recovered = createJobRunner(db, () => ({ kill() {} }), 1);
    const tail = recovered.output(job.id);
    assert.equal(tail.at(-1)?.id, live.at(-1)?.id);
    for (const [index, line] of tail.entries()) {
      const original = live.find((entry) => entry.id === line.id);
      assert.ok(original);
      assert.equal(line.at, original.at);
      assert.equal(line.stream, original.stream);
      assert.equal(Buffer.from(line.message).toString('utf8'), line.message);
      if (index > 0) assert.ok(line.id > (tail[index - 1]?.id ?? -1));
    }
    // Short lines all fit, so nothing is cut and nothing says so.
    if (lines.length === 80) assert.equal(tail[0]?.message, '0');
    else assert.ok(tail[0]?.message.startsWith('[truncated] '));
    assert.deepEqual(runner.output(job.id), live);
    recovered.close();
  }
});

void test('checkpoint failures retry once per interval with bounded safe diagnostics and recovery', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const db = openDb(':memory:');
  const runner = createJobRunner(db, () => ({ kill() {} }), 1);
  t.after(() => {
    db.$client.exec('DROP TRIGGER IF EXISTS reject_write');
    runner.close();
    db.$client.close();
  });
  const job = runner.track('fixture.failure');
  let attempts = 0;
  db.$client.function('write_attempt', () => ++attempts);
  db.$client.exec(
    "CREATE TRIGGER reject_write BEFORE UPDATE ON jobs BEGIN SELECT write_attempt(); SELECT RAISE(FAIL, 'raw sensitive driver error'); END",
  );
  job.log('first');
  t.mock.timers.tick(1000);
  assert.equal(attempts, 1);
  for (let index = 0; index < 4; index++) t.mock.timers.tick(1000);
  assert.equal(attempts, 5);
  assert.equal(runner.list()[0]?.status, 'running');
  assert.deepEqual(
    runner.output(job.id).map((line) => line.message),
    ['first', 'Job output checkpoint failed; retrying.'],
  );
  db.$client.exec('DROP TRIGGER reject_write');
  t.mock.timers.tick(1000);
  const raw = String(db.$client.prepare('SELECT output FROM jobs WHERE id = ?').get(job.id)?.output);
  assert.ok(raw.includes('first'));
  assert.ok(!raw.includes('raw sensitive'));
  db.$client.exec(
    "CREATE TRIGGER reject_write BEFORE UPDATE ON jobs BEGIN SELECT RAISE(FAIL, 'raw sensitive driver error'); END",
  );
  job.log('second');
  t.mock.timers.tick(1000);
  assert.equal(runner.output(job.id).filter((line) => line.stream === 'stderr').length, 2);
  assert.throws(() => job.finish('completed'), /^Error: Job final state could not be saved$/);
  t.mock.timers.tick(5000);
});

void test('a failed process final save reports a safe diagnostic and still drains the queue', (t) => {
  const db = openDb(':memory:');
  const processes: Parameters<StreamSpawn>[3][] = [];
  const runner = createJobRunner(
    db,
    (_bin, _args, _line, end) => {
      processes.push(end);
      return {
        kill() {
          end(null);
        },
      };
    },
    1,
  );
  t.after(() => {
    runner.close();
    db.$client.close();
  });
  const error = t.mock.method(console, 'error', () => {});
  const id = runner.start('fixture.failure', 'fake', []);
  const next = runner.start('fixture.next', 'fake', []);
  db.$client.exec(
    "CREATE TRIGGER reject_final BEFORE UPDATE ON jobs WHEN new.status = 'completed' BEGIN SELECT RAISE(FAIL, 'raw sensitive driver error'); END",
  );
  processes[0]?.(0);
  assert.equal(processes.length, 2);
  assert.equal(runner.list().find((job) => job.id === next)?.status, 'running');
  assert.equal(runner.output(id).at(-1)?.message, 'Job final state could not be saved.');
  assert.deepEqual(
    error.mock.calls.map((call) => call.arguments),
    [['Job final state could not be saved']],
  );
});

void test('shutdown reports final-save failure while cancelling every job and clearing timers', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const db = openDb(':memory:');
  let cancelled = 0;
  const runner = createJobRunner(
    db,
    () => ({
      kill() {
        cancelled++;
      },
    }),
    1,
  );
  runner.start('fixture.process', 'fake', []);
  const tracked = runner.track('fixture.tracked', {
    onCancel() {
      cancelled++;
    },
  });
  tracked.log('dirty');
  db.$client.exec(
    "CREATE TRIGGER reject_write BEFORE UPDATE ON jobs BEGIN SELECT RAISE(FAIL, 'raw sensitive driver error'); END",
  );
  assert.throws(() => runner.close(), /^Error: Job shutdown state could not be saved$/);
  assert.equal(cancelled, 2);
  assert.throws(() => runner.close(), /^Error: Job shutdown state could not be saved$/);
  db.$client.close();
  t.mock.timers.tick(5000);
});

void test('additive reason migration preserves historical output and leaves unknown cancellations null', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hub-jobs-upgrade-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const core = fileURLToPath(new URL('../../drizzle', import.meta.url));
  const before = join(directory, 'before');
  for (const name of readdirSync(core).filter((name) => name < '20261127213955_job_end_reason'))
    cpSync(join(core, name), join(before, name), { recursive: true });
  const file = join(directory, 'fixture.db');
  const old = openDatabase(file, before);
  const output = JSON.stringify([{ id: 5, at: 123, stream: 'stderr', message: 'old evidence' }]);
  const insert = old.$client.prepare(
    'INSERT INTO jobs (id, action, status, started_at, ended_at, exit_code, output) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  insert.run('historical', 'fixture.old', 'cancelled', 100, 200, null, output);
  insert.run('stale', 'fixture.old', 'queued', 100, null, null, output);
  old.$client.close();
  const db = openDb(file);
  const runner = createJobRunner(db, () => ({ kill() {} }), 1);
  t.after(() => {
    runner.close();
    db.$client.close();
  });
  assert.equal(runner.list().find((job) => job.id === 'historical')?.endReason, null);
  assert.equal(runner.list().find((job) => job.id === 'historical')?.endedAt, 200);
  assert.equal(runner.list().find((job) => job.id === 'stale')?.endReason, 'process_interrupted');
  for (const id of ['historical', 'stale'])
    assert.equal(db.$client.prepare('SELECT output FROM jobs WHERE id = ?').get(id)?.output, output);
});
