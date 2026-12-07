import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { emptyConfig } from './core/config.ts';
import { copy } from './modules/pomodoro/copy.ts';
import { pomodoroChimePath } from './modules/pomodoro/live.ts';
import { startNodePairFixture, type RecordedRun } from './testing/node-pair-fixture.ts';

const pomodoroStateSchema = z.object({
  phase: z.enum(['idle', 'focus', 'break']),
  completedFocusToday: z.number(),
});

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (predicate(value)) return value;
    await sleep(10);
  }
  throw new Error('Timed out waiting for condition');
}

function pomodoroRuns(calls: readonly RecordedRun[]) {
  return calls.filter((c) => c.cmd === 'notify-send' || c.cmd === 'pw-play');
}

void test('R3: completing a Pomodoro phase on primary runs notify-send and pw-play on secondary when sound is on, only notify-send when off', async (t) => {
  const shortPomodoro = {
    ...emptyConfig.pomodoro,
    focusMinutes: 0.001,
    shortBreakMinutes: 0.01,
  };
  const fx = await startNodePairFixture(t, { primaryPomodoro: shortPomodoro });

  const startRes = await fx.primaryCall('POST', 'pomodoro.start');
  assert.equal(startRes.ok, true);

  const firstBatch = await waitFor(
    () => pomodoroRuns(fx.secondaryRunCalls),
    (calls) => calls.some((c) => c.cmd === 'notify-send') && calls.some((c) => c.cmd === 'pw-play'),
  );
  assert.deepEqual(firstBatch, [
    { cmd: 'notify-send', args: ['--app-name', 'Hub', '--', copy.focusDone.title, copy.focusDone.body] },
    { cmd: 'pw-play', args: [pomodoroChimePath] },
  ]);
  assert.deepEqual(pomodoroRuns(fx.primaryRunCalls), []);

  assert.equal((await fx.primaryCall('POST', 'pomodoro.stop')).ok, true);
  assert.equal((await fx.primaryCall('POST', 'pomodoro.configure', { ...shortPomodoro, sound: false })).ok, true);
  fx.secondaryRunCalls.length = 0;

  assert.equal((await fx.primaryCall('POST', 'pomodoro.start')).ok, true);
  const secondBatch = await waitFor(
    () => pomodoroRuns(fx.secondaryRunCalls),
    (calls) => calls.some((c) => c.cmd === 'notify-send'),
  );
  await sleep(30);
  assert.deepEqual(secondBatch, [
    { cmd: 'notify-send', args: ['--app-name', 'Hub', '--', copy.focusDone.title, copy.focusDone.body] },
  ]);
  assert.deepEqual(pomodoroRuns(fx.primaryRunCalls), []);
});

void test('R3: with secondary offline the phase still completes and saves the session row', async (t) => {
  const shortPomodoro = {
    ...emptyConfig.pomodoro,
    focusMinutes: 0.001,
    shortBreakMinutes: 0.01,
  };
  const fx = await startNodePairFixture(t, { primaryPomodoro: shortPomodoro });

  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);

  assert.equal((await fx.primaryCall('POST', 'pomodoro.start')).ok, true);
  const state = await waitFor(
    async () => {
      const res = await fx.primaryCall('GET', 'pomodoro.state');
      assert.equal(res.ok, true);
      return pomodoroStateSchema.parse(res.data);
    },
    (s) => s.phase === 'break' && s.completedFocusToday === 1,
  );
  assert.equal(state.completedFocusToday, 1);
  assert.deepEqual(pomodoroRuns(fx.primaryRunCalls), []);
});
