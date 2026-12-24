import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase, openDb } from '../db/index.ts';
import { createCloudLimiterStore } from '../db/llm-usage.ts';
import { CLOUD_REST_MS, CloudLimiterError, createCloudLimiter } from './cloud-limiter.ts';

void test('cloud limiter enforces the rolling 60 s window and frees slots once timestamps age out', async () => {
  let clock = 1_000_000;
  const limiter = createCloudLimiter({ perMinute: 2, now: () => clock });
  let ran = 0;
  assert.equal(await limiter.run(async () => ++ran), 1);
  clock += 10_000;
  assert.equal(await limiter.run(async () => ++ran), 2);
  assert.equal(limiter.status().windowCount, 2);

  await assert.rejects(
    limiter.run(async () => ++ran),
    (error: unknown) => error instanceof CloudLimiterError && error.kind === 'limit',
  );
  assert.equal(ran, 2);

  clock += 50_000; // First timestamp aged out (60 s since first call).
  assert.equal(limiter.status().windowCount, 1);
  assert.equal(await limiter.run(async () => ++ran), 3);
});

void test('cloud limiter keeps window timestamps and 429 pause across a restart on the same SQLite database', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-cloud-limiter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'hub.db');
  let clock = 2_000_000;

  let db = openDb(dbPath);
  const first = createCloudLimiter({ perMinute: 2, store: createCloudLimiterStore(db), now: () => clock });
  await first.run(async () => 'one');
  await first.run(async () => 'two');
  assert.equal(first.status().windowCount, 2);
  db.$client.close();

  // Restart with a fresh limiter against the same database: window count is still 2.
  db = openDb(dbPath);
  const second = createCloudLimiter({ perMinute: 2, store: createCloudLimiterStore(db), now: () => clock });
  assert.equal(second.status().windowCount, 2);
  await assert.rejects(
    second.run(async () => 'three'),
    (error: unknown) => error instanceof CloudLimiterError && error.kind === 'limit',
  );

  // Advance past the 60 s window and trigger a 429 pause.
  clock += 60_001;
  await assert.rejects(
    second.run(async () => {
      const err = Object.assign(new Error('rate limit'), { status: 429, detail: 'too many requests' });
      throw err;
    }),
    (error: unknown) => error instanceof CloudLimiterError && error.kind === 'limit' && error.status === 429,
  );
  assert.equal(second.status().pausedUntil, clock + 60_000);
  db.$client.close();

  // Restart again during the 429 pause: still paused without hitting the provider.
  db = openDb(dbPath);
  t.after(() => db.$client.close());
  const third = createCloudLimiter({ perMinute: 2, store: createCloudLimiterStore(db), now: () => clock });
  let called = 0;
  assert.equal(third.status().pausedUntil, clock + 60_000);
  await assert.rejects(
    third.run(async () => {
      called += 1;
      return 'nope';
    }),
    (error: unknown) => error instanceof CloudLimiterError && error.kind === 'paused',
  );
  assert.equal(called, 0);
});

void test('cloud limiter pauses 60 s after 429, doubles on probe 429, and resets on success', async () => {
  let clock = 3_000_000;
  const limiter = createCloudLimiter({ perMinute: 10, now: () => clock });
  let calls = 0;
  const fail429 = async () => {
    calls += 1;
    throw Object.assign(new Error('rate limited'), { status: 429 });
  };

  await assert.rejects(limiter.run(fail429), { kind: 'limit', status: 429 });
  assert.equal(calls, 1);

  clock += 59_000;
  await assert.rejects(limiter.run(fail429), { kind: 'paused' });
  assert.equal(calls, 1);

  clock += 1_000;
  await assert.rejects(limiter.run(fail429), { kind: 'limit', status: 429 });
  assert.equal(calls, 2);

  clock += 119_000;
  await assert.rejects(limiter.run(fail429), { kind: 'paused' });
  assert.equal(calls, 2);

  clock += 1_000;
  assert.equal(
    await limiter.run(async () => {
      calls += 1;
      return 'ok';
    }),
    'ok',
  );
  assert.equal(calls, 3);
  assert.equal(limiter.status().pausedUntil, null);
});

void test('reserve leaves headroom for unreserved calls and never deadlocks when perMinute <= reserve', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 4_000_000 });
  // perMinute = 3, reserve = 5 -> effectiveReserve = 2, budget = 1 (never deadlocks).
  const limiter = createCloudLimiter({ perMinute: 3 });
  const order: string[] = [];

  await limiter.run(
    async () => {
      order.push('bg-1');
    },
    { reserve: 5 },
  );
  assert.deepEqual(order, ['bg-1']);

  // Second background call sees windowCount 1 >= budget 1 -> waits for 60 s while releasing the slot.
  let bg2Done = false;
  const bg2 = limiter.run(
    async () => {
      order.push('bg-2');
      bg2Done = true;
    },
    { reserve: 5 },
  );

  // Interactive callers without reserve use the 2 reserved slots immediately.
  await limiter.run(
    async () => {
      order.push('interactive-1');
    },
    { front: true },
  );
  await limiter.run(
    async () => {
      order.push('interactive-2');
    },
    { front: true },
  );
  assert.equal(bg2Done, false);
  assert.deepEqual(order, ['bg-1', 'interactive-1', 'interactive-2']);

  // Advance 60 s so all earlier timestamps expire and bg-2 runs.
  t.mock.timers.tick(60_001);
  await bg2;
  assert.equal(bg2Done, true);
  assert.deepEqual(order, ['bg-1', 'interactive-1', 'interactive-2', 'bg-2']);

  // perMinute = 1 with reserve = 5 -> effectiveReserve = 0, budget = 1 (still lets 1 call through).
  const tiny = createCloudLimiter({ perMinute: 1 });
  assert.equal(await tiny.run(async () => 'ok', { reserve: 5 }), 'ok');
});

/** Calls that stay in flight until the test ends them, in start order. */
function heldCalls() {
  const calls: { resolve: () => void; reject: (error: Error) => void }[] = [];
  return {
    calls,
    start: () =>
      new Promise<void>((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
  };
}
const refused = () => Object.assign(new Error('rate limited'), { status: 429 });
const settled = () => new Promise((resolve) => setImmediate(resolve));

void test('calls start together up to the cap, and the assistant starts while background calls wait', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const limiter = createCloudLimiter({ perMinute: 35 });
  const held = heldCalls();
  const background = Array.from({ length: 40 }, () => limiter.run(held.start, { reserve: 5 }));
  await settled();
  assert.equal(held.calls.length, 30);

  const front = Array.from({ length: 5 }, () => limiter.run(held.start, { front: true }));
  await settled();
  assert.equal(held.calls.length, 35);
  await assert.rejects(limiter.run(held.start, { front: true }), { kind: 'limit' });

  t.mock.timers.tick(59_999);
  await settled();
  assert.equal(held.calls.length, 35);
  t.mock.timers.tick(1);
  await settled();
  // The window is empty again: the 10 left start, although the first 35 are still in flight.
  assert.equal(held.calls.length, 45);
  for (const call of held.calls) call.resolve();
  await Promise.all([...background, ...front]);
});

void test('calls refused together count as one refusal: a 60 s pause, not 8 minutes', async () => {
  let clock = 1_000_000;
  const limiter = createCloudLimiter({ perMinute: 35, now: () => clock });
  const held = heldCalls();
  const runs = Array.from({ length: 30 }, () => limiter.run(held.start));
  await settled();
  for (const call of held.calls) call.reject(refused());
  const results = await Promise.allSettled(runs);
  assert.ok(results.every((result) => result.status === 'rejected'));
  assert.equal(limiter.status().pausedUntil, clock + 60_000);

  // The next refusal, after the pause, doubles it once.
  clock += 60_000;
  await assert.rejects(limiter.run(() => Promise.reject(refused())));
  assert.equal(limiter.status().pausedUntil, clock + 120_000);
});

void test('an answer to a call that left before the refusal does not end the pause', async () => {
  const limiter = createCloudLimiter({ perMinute: 35, now: () => 1_000_000 });
  const held = heldCalls();
  const runs = [limiter.run(held.start), limiter.run(held.start)];
  await settled();
  held.calls[0]?.reject(refused());
  await assert.rejects(runs[0] ?? Promise.resolve(), { kind: 'limit' });
  held.calls[1]?.resolve();
  await runs[1];
  assert.equal(limiter.status().pausedUntil, 1_060_000);
});

void test('after a pause one call tries first and the others follow its result; the assistant does not wait', async () => {
  let clock = 1_000_000;
  const limiter = createCloudLimiter({ perMinute: 35, now: () => clock });
  await assert.rejects(limiter.run(() => Promise.reject(refused())));
  clock += 60_000;
  const held = heldCalls();
  const first = [1, 2, 3].map(() => limiter.run(held.start));
  await settled();
  assert.equal(held.calls.length, 1);
  const front = limiter.run(held.start, { front: true });
  await settled();
  assert.equal(held.calls.length, 2);
  held.calls[0]?.reject(refused());
  const results = await Promise.allSettled(first);
  assert.deepEqual(
    results.map((result) => (result.status === 'rejected' ? result.reason.kind : result.status)),
    ['limit', 'paused', 'paused'],
  );
  held.calls[1]?.resolve();
  await front;

  clock += 120_000;
  const second = [1, 2, 3].map(() => limiter.run(held.start));
  await settled();
  assert.equal(held.calls.length, 3);
  held.calls[2]?.resolve();
  await settled();
  assert.equal(held.calls.length, 5);
  for (const call of held.calls) call.resolve();
  await Promise.all(second);
});

void test('a slow call does not rest the cloud when it answered somebody else meanwhile', async () => {
  let clock = 1_000_000;
  const limiter = createCloudLimiter({ perMinute: 35, now: () => clock });
  const held = heldCalls();
  const slow = limiter.run(held.start);
  clock += 10_000;
  await limiter.run(async () => 'ok');
  clock += 50_000;
  held.calls[0]?.reject(new CloudLimiterError('timeout'));
  await assert.rejects(slow, { kind: 'timeout' });
  assert.equal(await limiter.run(async () => 'still open'), 'still open');
});

void test('cancelling stops the calls that wait for a place', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const limiter = createCloudLimiter({ perMinute: 2 });
  const controller = new AbortController();
  let ran = 0;
  const run = () => limiter.run(async () => ++ran, { reserve: 1, signal: controller.signal });
  await run();
  const waiting = [run(), run()];
  controller.abort();
  for (const call of waiting) await assert.rejects(call, { name: 'AbortError' });
  t.mock.timers.tick(120_000);
  await settled();
  assert.equal(ran, 1);
});

void test('429 pause is isolated per profile across profile switches and DB reopen', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-cloud-limiter-profiles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'hub.db');
  let clock = 3_000_000;

  let db = openDb(dbPath);
  const first = createCloudLimiter({ perMinute: 5, store: createCloudLimiterStore(db), now: () => clock });
  await assert.rejects(
    first.run(
      async () => {
        throw Object.assign(new Error('HTTP 429 rate limited'), { status: 429 });
      },
      { profile: 'nvidia', perMinute: 5 },
    ),
    (error: unknown) => error instanceof CloudLimiterError && error.kind === 'limit' && error.status === 429,
  );
  const nvidiaPausedUntil = first.status('nvidia', 5).pausedUntil;
  assert.equal(typeof nvidiaPausedUntil, 'number');
  assert.equal(first.status('groq', 10).pausedUntil, null);
  assert.equal(await first.run(async () => 'groq-ok', { profile: 'groq', perMinute: 10 }), 'groq-ok');
  assert.equal(first.status('groq', 10).windowCount, 1);
  assert.equal(first.status('groq', 10).perMinute, 10);
  db.$client.close();

  db = openDb(dbPath);
  t.after(() => db.$client.close());
  const reopened = createCloudLimiter({ perMinute: 5, store: createCloudLimiterStore(db), now: () => clock });
  assert.equal(reopened.status('nvidia', 5).pausedUntil, nvidiaPausedUntil);
  assert.equal(reopened.status('groq', 10).pausedUntil, null);
  assert.equal(reopened.status('groq', 10).windowCount, 1);
  await assert.rejects(
    reopened.run(async () => 'should-not-run', { profile: 'nvidia', perMinute: 5 }),
    (error: unknown) => error instanceof CloudLimiterError && error.kind === 'paused',
  );
  assert.equal(await reopened.run(async () => 'groq-still-ok', { profile: 'groq', perMinute: 10 }), 'groq-still-ok');
});

void test('migrating pre-profile cloud_limiter DB moves id=1 row to profile default', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-cloud-limiter-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const preMigrationsDir = join(dir, 'pre-drizzle');
  const realMigrationsDir = fileURLToPath(new URL('../../drizzle', import.meta.url));
  const entries = await readdir(realMigrationsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name <= '20261216203552_tricky_hiroim') {
      await cp(join(realMigrationsDir, entry.name), join(preMigrationsDir, entry.name), { recursive: true });
    }
  }

  const dbPath = join(dir, 'legacy.db');
  const legacyClock = 4_000_000;
  const legacyDb = openDatabase(dbPath, preMigrationsDir);
  legacyDb.$client
    .prepare(
      'INSERT INTO cloud_limiter (id, calls_json, paused_until, next_pause_ms, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(1, JSON.stringify([legacyClock - 10_000]), legacyClock + 30_000, 60_000, legacyClock - 10_000);
  legacyDb.$client.close();

  const migratedDb = openDb(dbPath);
  t.after(() => migratedDb.$client.close());
  const limiter = createCloudLimiter({
    perMinute: 5,
    store: createCloudLimiterStore(migratedDb),
    now: () => legacyClock,
  });
  assert.deepEqual(limiter.status('default', 5), {
    windowCount: 1,
    perMinute: 5,
    pausedUntil: legacyClock + 30_000,
  });
  await assert.rejects(
    limiter.run(async () => 'blocked', { profile: 'default', perMinute: 5 }),
    (error: unknown) => error instanceof CloudLimiterError && error.kind === 'paused',
  );
  assert.equal(await limiter.run(async () => 'groq-ok', { profile: 'groq', perMinute: 5 }), 'groq-ok');
});

void test('cloud limiter rests after a timeout, lets a last resort through, and a success ends the rest', async () => {
  let clock = 1_000_000;
  const limiter = createCloudLimiter({ perMinute: 30, now: () => clock });
  const slow = () => Promise.reject(new CloudLimiterError('timeout'));
  const isKind = (kind: string) => (error: unknown) => error instanceof CloudLimiterError && error.kind === kind;
  let ran = 0;
  const answer = async () => ++ran;

  await assert.rejects(limiter.run(slow), isKind('timeout'));
  await assert.rejects(limiter.run(answer), isKind('paused'));
  assert.equal(ran, 0);
  clock += CLOUD_REST_MS - 1;
  await assert.rejects(limiter.run(answer), isKind('paused'));
  clock += 1;
  assert.equal(await limiter.run(answer), 1);

  await assert.rejects(limiter.run(slow), isKind('timeout'));
  assert.equal(await limiter.run(answer, { lastResort: true }), 2);
  assert.equal(await limiter.run(answer), 3);
});
