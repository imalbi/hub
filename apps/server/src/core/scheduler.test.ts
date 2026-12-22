import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCError } from '@trpc/server';
import { openDb } from '../db/index.ts';
import { jobSchedules } from '../db/schema.ts';
import { createScheduler, classifySkipReason, missedDailyRun, nextRun, type ScheduleTarget } from './scheduler.ts';

function noopLog() {
  return {
    warn() {},
    error() {},
  };
}

function withFakeClock(t: import('node:test').TestContext, initialNow: number) {
  t.mock.timers.enable({ apis: ['setTimeout'], now: initialNow });
  let currentNow = initialNow;
  const advance = async (ms: number) => {
    currentNow += ms;
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    now: () => currentNow,
    advance,
  };
}

function withRomeTz(fn: () => void) {
  const previous = process.env.TZ;
  process.env.TZ = 'Europe/Rome';
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

void test('A1: migration creates job_schedules table in SQLite', () => {
  const db = openDb(':memory:');
  try {
    db.insert(jobSchedules)
      .values({
        id: 'sched-1',
        action: 'calendar.brief.refresh',
        kind: 'daily',
        time: '07:30',
        weekdays: null,
        everyMinutes: null,
        enabled: true,
        lastRunAt: null,
        lastOutcome: null,
        lastMessage: null,
      })
      .run();
    const rows = db.select().from(jobSchedules).all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.action, 'calendar.brief.refresh');
    assert.equal(rows[0]?.enabled, true);
  } finally {
    db.$client.close();
  }
});

void test('A1: nextRun schedules daily actions before/after target time and respects disabled', () => {
  withRomeTz(() => {
    const schedule: ScheduleTarget = {
      kind: 'daily',
      time: '08:30',
      weekdays: null,
      everyMinutes: null,
      enabled: true,
      lastRunAt: null,
    };
    const morningBefore = new Date(2026, 4, 5, 7, 15, 0, 0).getTime();
    assert.equal(nextRun(schedule, morningBefore), new Date(2026, 4, 5, 8, 30, 0, 0).getTime());

    const exactBoundary = new Date(2026, 4, 5, 8, 30, 0, 0).getTime();
    assert.equal(nextRun(schedule, exactBoundary), exactBoundary);

    const alreadyRanToday: ScheduleTarget = { ...schedule, lastRunAt: exactBoundary };
    assert.equal(nextRun(alreadyRanToday, exactBoundary), new Date(2026, 4, 6, 8, 30, 0, 0).getTime());

    const laterToday = new Date(2026, 4, 5, 9, 0, 0, 0).getTime();
    assert.equal(nextRun(schedule, laterToday), new Date(2026, 4, 6, 8, 30, 0, 0).getTime());

    assert.equal(nextRun({ ...schedule, enabled: false }, morningBefore), null);
  });
});

void test('A1: nextRun filters matching weekdays bitmask (Sunday bit 0..Saturday bit 6)', () => {
  withRomeTz(() => {
    // Mon-Fri bitmask: bits 1..5 = 0b0111110 = 62
    const weekdaysOnly = 0b0111110;
    const schedule: ScheduleTarget = {
      kind: 'daily',
      time: '23:00',
      weekdays: weekdaysOnly,
      everyMinutes: null,
      enabled: true,
      lastRunAt: null,
    };
    // 2026-05-08 is Friday; at 23:30 the next matching weekday is Monday 2026-05-11.
    const fridayLate = new Date(2026, 4, 8, 23, 30, 0, 0).getTime();
    assert.equal(nextRun(schedule, fridayLate), new Date(2026, 4, 11, 23, 0, 0, 0).getTime());

    // Sunday only (bit 0 = 1)
    const sundayOnly: ScheduleTarget = { ...schedule, weekdays: 1 };
    const saturdayNoon = new Date(2026, 4, 9, 12, 0, 0, 0).getTime();
    assert.equal(nextRun(sundayOnly, saturdayNoon), new Date(2026, 4, 10, 23, 0, 0, 0).getTime());

    assert.equal(nextRun({ ...schedule, weekdays: 0 }, fridayLate), null);
  });
});

void test('A1: nextRun computes every-N minutes schedules (>= 15)', () => {
  const base = Date.UTC(2026, 4, 5, 10, 0, 0, 0);
  const schedule: ScheduleTarget = {
    kind: 'every',
    time: null,
    weekdays: null,
    everyMinutes: 30,
    enabled: true,
    lastRunAt: null,
  };
  assert.equal(nextRun(schedule, base), base);

  const ranAtBase: ScheduleTarget = { ...schedule, lastRunAt: base };
  assert.equal(nextRun(ranAtBase, base + 10 * 60_000), base + 30 * 60_000);
  assert.equal(nextRun(ranAtBase, base + 45 * 60_000), base + 45 * 60_000);
  assert.equal(nextRun({ ...ranAtBase, everyMinutes: 10 }, base), null);
});

void test('A1: nextRun handles DST spring-forward and fall-back in Europe/Rome', () => {
  withRomeTz(() => {
    // Spring forward 2026-03-29: 02:00 CET -> 03:00 CEST (23h day).
    const springSchedule: ScheduleTarget = {
      kind: 'daily',
      time: '03:30',
      weekdays: null,
      everyMinutes: null,
      enabled: true,
      lastRunAt: null,
    };
    const beforeSpring = Date.UTC(2026, 2, 29, 0, 30, 0, 0); // 01:30 CET
    const springTarget = nextRun(springSchedule, beforeSpring);
    assert.equal(springTarget, Date.UTC(2026, 2, 29, 1, 30, 0, 0)); // 03:30 CEST is 60 min later, not 120

    // Fall back 2026-10-25: 03:00 CEST -> 02:00 CET (25h day).
    const fallRepeatedHour: ScheduleTarget = {
      kind: 'daily',
      time: '02:30',
      weekdays: null,
      everyMinutes: null,
      enabled: true,
      lastRunAt: null,
    };
    const beforeFirst0230 = Date.UTC(2026, 9, 25, 0, 15, 0, 0); // 02:15 CEST
    const first0230 = nextRun(fallRepeatedHour, beforeFirst0230);
    assert.equal(first0230, Date.UTC(2026, 9, 25, 0, 30, 0, 0)); // 02:30 CEST

    // After running at 02:30 CEST, during the second 02:xx hour (02:15 CET = 01:15Z), must wait for next day.
    const duringSecond02xx = Date.UTC(2026, 9, 25, 1, 15, 0, 0);
    assert.equal(
      nextRun({ ...fallRepeatedHour, lastRunAt: first0230 }, duringSecond02xx),
      Date.UTC(2026, 9, 26, 1, 30, 0, 0), // 2026-10-26 02:30 CET
    );

    const beforeFall0330 = Date.UTC(2026, 9, 25, 0, 45, 0, 0); // 02:45 CEST
    assert.equal(
      nextRun(springSchedule, beforeFall0330),
      Date.UTC(2026, 9, 25, 2, 30, 0, 0), // 03:30 CET is 105 min later, not 45
    );
  });
});

void test('A1: missedDailyRun detects runs missed by less than 12 hours including across midnight', () => {
  withRomeTz(() => {
    const morning: ScheduleTarget = {
      kind: 'daily',
      time: '07:00',
      weekdays: null,
      everyMinutes: null,
      enabled: true,
      lastRunAt: null,
    };
    const elevenHoursLater = new Date(2026, 4, 5, 18, 0, 0, 0).getTime();
    assert.equal(missedDailyRun(morning, elevenHoursLater), new Date(2026, 4, 5, 7, 0, 0, 0).getTime());

    const twelveHoursLater = new Date(2026, 4, 5, 19, 0, 0, 0).getTime();
    assert.equal(missedDailyRun(morning, twelveHoursLater), null);

    const ranToday = { ...morning, lastRunAt: new Date(2026, 4, 5, 7, 0, 0, 0).getTime() };
    assert.equal(missedDailyRun(ranToday, elevenHoursLater), null);

    // Cross-midnight window: 23:00 yesterday checked at 03:00 today (4h missed).
    const lateNight: ScheduleTarget = {
      kind: 'daily',
      time: '23:00',
      weekdays: 1 << new Date(2026, 4, 4, 23, 0, 0, 0).getDay(),
      everyMinutes: null,
      enabled: true,
      lastRunAt: null,
    };
    const earlyNextDay = new Date(2026, 4, 5, 3, 0, 0, 0).getTime();
    assert.equal(missedDailyRun(lateNight, earlyNextDay), new Date(2026, 4, 4, 23, 0, 0, 0).getTime());
  });
});

void test('A2: due daily run fires once at target time and records ok outcome', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());

  const previous = process.env.TZ;
  process.env.TZ = 'Europe/Rome';
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });

  const startMs = new Date(2026, 4, 5, 8, 50, 0, 0).getTime();
  const clock = withFakeClock(t, startMs);
  db.insert(jobSchedules)
    .values({
      id: 'daily-1',
      action: 'calendar.brief.refresh',
      kind: 'daily',
      time: '09:00',
      weekdays: null,
      everyMinutes: null,
      enabled: true,
      lastRunAt: null,
      lastOutcome: null,
      lastMessage: null,
    })
    .run();

  const calls: string[] = [];
  const scheduler = createScheduler({
    db,
    log: noopLog(),
    now: clock.now,
    invoke: async (action) => {
      calls.push(action);
    },
  });
  t.after(() => scheduler.close());

  scheduler.start();
  assert.deepEqual(calls, []);

  await clock.advance(10 * 60_000);
  await scheduler.flush();
  assert.deepEqual(calls, ['calendar.brief.refresh']);

  const [row] = db.select().from(jobSchedules).all();
  assert.equal(row?.lastOutcome, 'ok');
  assert.equal(row?.lastMessage, null);
  assert.equal(row?.lastRunAt?.getTime(), startMs + 10 * 60_000);

  // Advancing 2 hours past the slot must not fire again on the same day.
  await clock.advance(2 * 60 * 60_000);
  await scheduler.flush();
  assert.deepEqual(calls, ['calendar.brief.refresh']);
});

void test('A2: overlapping fire for the same schedule is skipped until in-flight run settles', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());

  const startMs = Date.UTC(2026, 4, 5, 10, 0, 0, 0);
  const clock = withFakeClock(t, startMs);
  db.insert(jobSchedules)
    .values({
      id: 'every-1',
      action: 'lavoro.mailCheck.run',
      kind: 'every',
      time: null,
      weekdays: null,
      everyMinutes: 15,
      enabled: true,
      lastRunAt: new Date(startMs),
      lastOutcome: 'ok',
      lastMessage: null,
    })
    .run();

  let count = 0;
  let releaseFirst!: () => void;
  const firstDone = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const scheduler = createScheduler({
    db,
    log: noopLog(),
    now: clock.now,
    invoke: async () => {
      count++;
      if (count === 1) await firstDone;
    },
  });
  t.after(() => scheduler.close());

  scheduler.start();
  // First scheduled tick at +15 min enters invoke and stays pending.
  await clock.advance(15 * 60_000);
  assert.equal(count, 1);

  // Triggering runNow and advancing while first run is in-flight must skip overlap.
  const overlapping = await scheduler.runNow('every-1');
  assert.equal(overlapping.skipped, true);
  await clock.advance(20 * 60_000);
  assert.equal(count, 1);

  // Once the first run completes, subsequent interval fires normally.
  releaseFirst();
  await scheduler.flush();
  await clock.advance(15 * 60_000);
  await scheduler.flush();
  assert.equal(count, 2);
});

void test('A2: records skipped for PRECONDITION_FAILED and failed for unexpected errors', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());

  const startMs = Date.UTC(2026, 4, 5, 10, 0, 0, 0);
  const clock = withFakeClock(t, startMs);
  db.insert(jobSchedules)
    .values([
      {
        id: 'skip-1',
        action: 'lavoro.raccogli',
        kind: 'every',
        time: null,
        weekdays: null,
        everyMinutes: 15,
        enabled: true,
        lastRunAt: new Date(startMs),
        lastOutcome: null,
        lastMessage: null,
      },
      {
        id: 'fail-1',
        action: 'news.refresh',
        kind: 'every',
        time: null,
        weekdays: null,
        everyMinutes: 15,
        enabled: true,
        lastRunAt: new Date(startMs),
        lastOutcome: null,
        lastMessage: null,
      },
    ])
    .run();

  const scheduler = createScheduler({
    db,
    log: noopLog(),
    now: clock.now,
    invoke: async (action) => {
      if (action === 'lavoro.raccogli') {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'PC spento' });
      }
      throw new Error('Upstream timeout');
    },
  });
  t.after(() => scheduler.close());

  scheduler.start();
  await clock.advance(15 * 60_000);
  await scheduler.flush();

  const rows = Object.fromEntries(
    db
      .select()
      .from(jobSchedules)
      .all()
      .map((row) => [row.id, row]),
  );
  assert.equal(rows['skip-1']?.lastOutcome, 'skipped');
  assert.equal(rows['skip-1']?.lastMessage, 'PC spento');
  assert.equal(rows['fail-1']?.lastOutcome, 'failed');
  assert.equal(rows['fail-1']?.lastMessage, 'Upstream timeout');
});

void test('A2: catch-up at startup runs daily schedule missed by < 12h once and ignores >= 12h or already run', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());

  const previous = process.env.TZ;
  process.env.TZ = 'Europe/Rome';
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });

  const bootAt10 = new Date(2026, 4, 5, 10, 0, 0, 0).getTime();
  const clock = withFakeClock(t, bootAt10);
  db.insert(jobSchedules)
    .values([
      {
        id: 'missed-recent',
        action: 'calendar.brief.refresh',
        kind: 'daily',
        time: '07:00', // 3h ago -> catch up
        weekdays: null,
        everyMinutes: null,
        enabled: true,
        lastRunAt: null,
        lastOutcome: null,
        lastMessage: null,
      },
      {
        id: 'missed-too-old',
        action: 'news.refresh',
        kind: 'daily',
        time: '21:00', // yesterday 21:00 -> 13h ago -> do not catch up
        weekdays: null,
        everyMinutes: null,
        enabled: true,
        lastRunAt: null,
        lastOutcome: null,
        lastMessage: null,
      },
      {
        id: 'already-ran',
        action: 'backup.run',
        kind: 'daily',
        time: '08:00',
        weekdays: null,
        everyMinutes: null,
        enabled: true,
        lastRunAt: new Date(new Date(2026, 4, 5, 8, 5, 0, 0).getTime()),
        lastOutcome: 'ok',
        lastMessage: null,
      },
    ])
    .run();

  const fired: string[] = [];
  const scheduler = createScheduler({
    db,
    log: noopLog(),
    now: clock.now,
    invoke: async (action) => {
      fired.push(action);
    },
  });
  t.after(() => scheduler.close());

  scheduler.start();
  await clock.advance(30_000);
  await scheduler.flush();
  assert.deepEqual(fired, ['calendar.brief.refresh']);
});

void test('A2: re-arms hourly cap without premature execution for multi-hour wait', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());

  const previous = process.env.TZ;
  process.env.TZ = 'Europe/Rome';
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });

  const startMs = new Date(2026, 4, 5, 10, 0, 0, 0).getTime();
  const clock = withFakeClock(t, startMs);
  db.insert(jobSchedules)
    .values({
      id: 'night-1',
      action: 'lavoro.raccogli',
      kind: 'daily',
      time: '13:00', // 3 hours away
      weekdays: null,
      everyMinutes: null,
      enabled: true,
      lastRunAt: null,
      lastOutcome: null,
      lastMessage: null,
    })
    .run();

  let ran = 0;
  const scheduler = createScheduler({
    db,
    log: noopLog(),
    now: clock.now,
    invoke: async () => {
      ran++;
    },
  });
  t.after(() => scheduler.close());

  scheduler.start();
  await clock.advance(60 * 60_000); // 11:00 (re-arm 1)
  assert.equal(ran, 0);
  await clock.advance(60 * 60_000); // 12:00 (re-arm 2)
  assert.equal(ran, 0);
  await clock.advance(60 * 60_000); // 13:00 (fires!)
  await scheduler.flush();
  assert.equal(ran, 1);
});

void test('A2: startup waits 30 s before catch-up for overdue interval schedule', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const startMs = new Date(2026, 4, 5, 10, 0, 0, 0).getTime();
  const clock = withFakeClock(t, startMs);
  db.insert(jobSchedules)
    .values({
      id: 'mail-check-overdue',
      action: 'lavoro.mailCheck.run',
      kind: 'every',
      time: null,
      weekdays: null,
      everyMinutes: 30,
      enabled: true,
      lastRunAt: new Date(startMs - 40 * 60_000),
      lastOutcome: 'ok',
      lastMessage: null,
    })
    .run();

  const fired: string[] = [];
  const scheduler = createScheduler({
    db,
    log: noopLog(),
    now: clock.now,
    invoke: async (action) => {
      fired.push(action);
    },
  });
  t.after(() => scheduler.close());

  scheduler.start();
  await clock.advance(29_000);
  await scheduler.flush();
  assert.deepEqual(fired, []);
  await clock.advance(1_000);
  await scheduler.flush();
  assert.deepEqual(fired, ['lavoro.mailCheck.run']);
});

void test('classifySkipReason maps allowlisted precondition reasons only and hides raw failures', () => {
  assert.equal(classifySkipReason('skipped', 'Peer node offline'), 'pc_off');
  assert.equal(classifySkipReason('skipped', 'Module is off'), 'module_off');
  assert.equal(classifySkipReason('skipped', 'Action unavailable'), 'unavailable');
  assert.equal(classifySkipReason('skipped', 'ENOENT: /var/lib/hub/secret leaked'), null);
  assert.equal(classifySkipReason('failed', 'Secret token error'), null);
});

void test('188 A: never-run every 30 schedule waits 1 minute after startup before firing', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const startMs = new Date(2026, 4, 5, 10, 0, 0, 0).getTime();
  const clock = withFakeClock(t, startMs);
  db.insert(jobSchedules)
    .values({
      id: 'mail-check',
      action: 'lavoro.mailCheck.run',
      kind: 'every',
      time: null,
      weekdays: null,
      everyMinutes: 30,
      enabled: true,
      lastRunAt: null,
      lastOutcome: null,
      lastMessage: null,
    })
    .run();

  const fired: string[] = [];
  const scheduler = createScheduler({
    db,
    log: noopLog(),
    now: clock.now,
    invoke: async (action) => {
      fired.push(action);
    },
  });
  t.after(() => scheduler.close());

  scheduler.start();
  assert.deepEqual(fired, []);
  assert.equal(scheduler.list()[0]?.nextRunAt, startMs + 60_000);

  await clock.advance(30_000);
  await scheduler.flush();
  assert.deepEqual(fired, []);

  await clock.advance(29_000);
  await scheduler.flush();
  assert.deepEqual(fired, []);

  await clock.advance(1_000);
  await scheduler.flush();
  assert.deepEqual(fired, ['lavoro.mailCheck.run']);
});
