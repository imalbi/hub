import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { emptyConfig } from '../../core/config.ts';
import { openDb } from '../../db/index.ts';
import { pomodoroSessions } from '../../db/schema.ts';
import { createFakeDesktop } from '../../testing/fake-desktop.ts';
import type { DesktopNotification } from '../../core/node-protocol.ts';
import { copy } from './copy.ts';
import { createPomodoro, pomodoroChimePath } from './live.ts';

afterEach(() => mock.timers.reset());

void test('a timeout completes, persists, notifies and pushes without a polling interval', async (t) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: new Date(2026, 10, 4, 10) });
  const db = openDb(':memory:');
  const notifications: string[][] = [];
  const timer = createPomodoro(db, createFakeDesktop({ notifications }), {
    ...emptyConfig.pomodoro,
    focusMinutes: 0.05,
  });
  t.after(() => {
    timer.close();
    db.$client.close();
  });
  const abort = new AbortController();
  const sub = timer.subscribe(abort.signal);
  assert.equal((await sub.next()).value?.phase, 'idle');
  const started = sub.next();
  timer.act('start');
  assert.equal((await started).value?.phase, 'focus');
  const ended = sub.next();
  mock.timers.tick(3000);
  await flush();
  assert.equal((await ended).value?.phase, 'break');
  assert.equal(timer.state().completedFocusToday, 1);
  const rows = db.select().from(pomodoroSessions).all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.completed, true);
  assert.equal(rows[0]?.endedAt?.getTime(), Date.now());
  assert.deepEqual(notifications, [
    ['--app-name', 'Hub', '--', 'Concentrazione completata', 'È il momento di una pausa.'],
  ]);
  const idle = sub.next();
  mock.timers.tick(300_000);
  await flush();
  assert.equal((await idle).value?.phase, 'idle');
  assert.deepEqual(notifications.at(-1), [
    '--app-name',
    'Hub',
    '--',
    'Pausa terminata',
    'Puoi iniziare una nuova sessione.',
  ]);
  assert.deepEqual(
    db
      .select()
      .from(pomodoroSessions)
      .all()
      .map((row) => [row.kind, row.completed]),
    [
      ['focus', true],
      ['break', true],
    ],
  );
  abort.abort();
  await sub.return();
});

void test('pause cancels expiry, resume reschedules, skip and stop store incomplete rows', (t) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 10, 4, 10) });
  const db = openDb(':memory:');
  const notifications: string[][] = [];
  const timer = createPomodoro(db, createFakeDesktop({ notifications }), {
    ...emptyConfig.pomodoro,
    focusMinutes: 0.05,
  });
  t.after(() => {
    timer.close();
    db.$client.close();
  });
  timer.act('start');
  mock.timers.tick(1000);
  timer.act('pause');
  mock.timers.tick(10_000);
  assert.equal(timer.state().pausedRemainingMs, 2000);
  assert.equal(db.select().from(pomodoroSessions).all().length, 0);
  timer.act('resume');
  mock.timers.tick(1999);
  assert.equal(timer.state().phase, 'focus');
  timer.act('skip');
  timer.act('stop');
  assert.equal(notifications.length, 0);
  assert.deepEqual(
    db
      .select()
      .from(pomodoroSessions)
      .all()
      .map((row) => [row.kind, row.completed]),
    [
      ['focus', false],
      ['break', false],
    ],
  );
});

void test('history is counted by local completion day and resets at midnight even while idle', async (t) => {
  const now = new Date(2026, 10, 4, 23, 59, 59).getTime();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const db = openDb(':memory:');
  db.insert(pomodoroSessions)
    .values([
      { kind: 'focus', startedAt: new Date(now - 1000), endedAt: new Date(now), completed: true },
      { kind: 'focus', startedAt: new Date(2026, 10, 3), endedAt: new Date(2026, 10, 3), completed: true },
      { kind: 'focus', startedAt: new Date(now), endedAt: new Date(now), completed: false },
    ])
    .run();
  const timer = createPomodoro(db, createFakeDesktop(), emptyConfig.pomodoro);
  t.after(() => {
    timer.close();
    db.$client.close();
  });
  const abort = new AbortController();
  const sub = timer.subscribe(abort.signal);
  assert.equal((await sub.next()).value?.completedFocusToday, 1);
  const changed = sub.next();
  mock.timers.tick(1000);
  await flush();
  assert.equal((await changed).value?.completedFocusToday, 0);
  abort.abort();
  await sub.return();
});

void test('completed history from earlier days restores the long-break cycle', (t) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 10, 4, 10) });
  const db = openDb(':memory:');
  db.insert(pomodoroSessions)
    .values(
      Array.from({ length: 3 }, (): typeof pomodoroSessions.$inferInsert => ({
        kind: 'focus',
        startedAt: new Date(2026, 10, 3),
        endedAt: new Date(2026, 10, 3),
        completed: true,
      })),
    )
    .run();
  const timer = createPomodoro(db, createFakeDesktop(), { ...emptyConfig.pomodoro, focusMinutes: 0.05 });
  t.after(() => {
    timer.close();
    db.$client.close();
  });
  assert.equal(timer.state().completedFocusToday, 0);
  timer.act('start');
  mock.timers.tick(3000);
  assert.equal(timer.state().durationMs, 900_000);
  assert.equal(timer.state().completedFocusToday, 1);
});

void test('the chime plays through pw-play on natural endings only, and not with sound off', (t) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 10, 4, 10) });
  const db = openDb(':memory:');
  const sounds: string[] = [];
  const timer = createPomodoro(db, createFakeDesktop({ sounds }), {
    ...emptyConfig.pomodoro,
    focusMinutes: 0.05,
  });
  t.after(() => {
    timer.close();
    db.$client.close();
  });
  timer.act('start');
  timer.act('skip');
  timer.act('stop');
  assert.deepEqual(sounds, []);
  timer.act('start');
  mock.timers.tick(3000);
  assert.equal(sounds.length, 1);
  assert.match(sounds[0] ?? '', /chime\.wav$/);
  assert.equal(timer.state().lastCompletedAt, Date.now());
  timer.act('stop');
  timer.configure({ ...timer.state().settings, sound: false });
  timer.act('start');
  mock.timers.tick(3000);
  assert.equal(timer.state().phase, 'break');
  assert.equal(sounds.length, 1);
});

void test('configure persists across a restart and applies from the next phase', (t) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 10, 4, 10) });
  const db = openDb(':memory:');
  const first = createPomodoro(db, createFakeDesktop(), emptyConfig.pomodoro);
  t.after(() => db.$client.close());
  first.act('start');
  const fiftyTen = { focusMinutes: 50, shortBreakMinutes: 10, longBreakMinutes: 15, longBreakEvery: 0, sound: true };
  first.configure(fiftyTen);
  assert.equal(first.state().durationMs, 25 * 60_000);
  assert.deepEqual(first.state().settings, fiftyTen);
  first.act('skip');
  assert.equal(first.state().durationMs, 10 * 60_000);
  first.close();
  const second = createPomodoro(db, createFakeDesktop(), emptyConfig.pomodoro);
  t.after(() => second.close());
  assert.deepEqual(second.state().settings, fiftyTen);
  second.act('start');
  assert.equal(second.state().durationMs, 50 * 60_000);
});

// Plan 19: the hub replays its last state to a late subscriber; a stale `serverNow` in it made a view opened later
// count from the moment of that push (25:00 a minute into a session).
void test('a subscriber that joins later gets the server time of now, not of the last push', async (t) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: new Date(2026, 10, 4, 10) });
  const db = openDb(':memory:');
  const timer = createPomodoro(db, createFakeDesktop({ notifications: [] }), emptyConfig.pomodoro);
  t.after(() => {
    timer.close();
    db.$client.close();
  });
  const first = new AbortController();
  const early = timer.subscribe(first.signal);
  await early.next();
  const started = early.next();
  timer.act('start');
  await started;
  mock.timers.tick(60_000);
  const second = new AbortController();
  const late = timer.subscribe(second.signal);
  const joined = (await late.next()).value;
  assert.equal(joined?.serverNow, Date.now());
  first.abort();
  second.abort();
  await early.return();
  await late.return();
});

void test('startTagged exposes the active tag to state and subscribers and preserves it on failed start', async (t) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 10, 4, 10) });
  const db = openDb(':memory:');
  const timer = createPomodoro(db, createFakeDesktop(), { ...emptyConfig.pomodoro, focusMinutes: 0.05 });
  t.after(() => {
    timer.close();
    db.$client.close();
  });
  assert.equal(timer.state().tag, null);
  const abort = new AbortController();
  const sub = timer.subscribe(abort.signal);
  assert.equal((await sub.next()).value?.tag, null);
  const started = sub.next();
  timer.act('start', 'study/g1');
  assert.equal(timer.state().tag, 'study/g1');
  assert.equal((await started).value?.tag, 'study/g1');

  assert.throws(() => timer.act('start', 'study/other'), /Invalid Pomodoro transition/);
  assert.equal(timer.state().tag, 'study/g1');

  timer.act('pause');
  assert.equal(timer.state().tag, 'study/g1');
  timer.act('resume');
  assert.equal(timer.state().tag, 'study/g1');

  timer.act('stop');
  assert.equal(timer.state().tag, null);

  timer.act('start', 'study/g2');
  assert.equal(timer.state().tag, 'study/g2');
  mock.timers.tick(3000);
  assert.equal(timer.state().phase, 'break');
  assert.equal(timer.state().tag, null);

  abort.abort();
  await sub.return();
});

void test('suspend catches up on the next wall-clock check without a state read', async (t) => {
  const start = new Date(2026, 10, 4, 10).getTime();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const db = openDb(':memory:');
  const timer = createPomodoro(db, createFakeDesktop(), emptyConfig.pomodoro);
  t.after(() => {
    timer.close();
    db.$client.close();
  });
  const abort = new AbortController();
  t.after(() => abort.abort());
  const sub = timer.subscribe(abort.signal);
  await sub.next();
  timer.act('start');
  await sub.next();
  // Date advances during suspend, while libuv's monotonic timers do not.
  t.mock.method(Date, 'now', () => start + 40 * 60_000);
  mock.timers.tick(30_000);
  await flush();
  const rows = db.select().from(pomodoroSessions).all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.endedAt?.getTime(), start + 25 * 60_000);
  assert.equal(rows[1]?.endedAt?.getTime(), start + 30 * 60_000);
  assert.equal((await sub.next()).value?.phase, 'idle');
  assert.equal(timer.state().lastCompletedAt, start + 30 * 60_000);
  assert.equal(timer.state().completedFocusToday, 1);
  mock.timers.tick(30_000);
  assert.equal(db.select().from(pomodoroSessions).all().length, 2);
  abort.abort();
  await sub.return();
});

void test('R2: completed phase on a primary calls desktopNotify, never run', (t) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 10, 4, 10) });
  const db = openDb(':memory:');
  const notifications: string[][] = [];
  const sounds: string[] = [];
  const desktopNotifications: DesktopNotification[] = [];
  const timer = createPomodoro(
    db,
    createFakeDesktop({ notifications, sounds }),
    { ...emptyConfig.pomodoro, focusMinutes: 0.05, shortBreakMinutes: 0.05 },
    () => {},
    () => {},
    (n) => {
      desktopNotifications.push(n);
      return true;
    },
  );
  t.after(() => {
    timer.close();
    db.$client.close();
  });

  timer.act('start');
  mock.timers.tick(3000);
  assert.deepEqual(desktopNotifications, [{ ...copy.focusDone, sound: true }]);
  assert.deepEqual(notifications, []);
  assert.deepEqual(sounds, []);

  timer.configure({ ...timer.state().settings, sound: false });
  mock.timers.tick(3000);
  assert.deepEqual(desktopNotifications, [
    { ...copy.focusDone, sound: true },
    { ...copy.breakDone, sound: false },
  ]);
  assert.deepEqual(notifications, []);
  assert.deepEqual(sounds, []);
});

void test('R2: standalone keeps notify-send and pw-play', (t) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 10, 4, 10) });
  const db = openDb(':memory:');
  const notifications: string[][] = [];
  const sounds: string[] = [];
  const timer = createPomodoro(db, createFakeDesktop({ notifications, sounds }), {
    ...emptyConfig.pomodoro,
    focusMinutes: 0.05,
    shortBreakMinutes: 0.05,
  });
  t.after(() => {
    timer.close();
    db.$client.close();
  });

  timer.act('start');
  mock.timers.tick(3000);
  assert.deepEqual(notifications, [['--app-name', 'Hub', '--', copy.focusDone.title, copy.focusDone.body]]);
  assert.deepEqual(sounds, [pomodoroChimePath]);
});
