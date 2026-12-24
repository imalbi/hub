import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pillSchema } from './core/pill.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

type Pair = Awaited<ReturnType<typeof startNodePairFixture>>;

async function pillOn(fx: Pair, wanted: boolean) {
  for (let i = 0; i < 200; i++) {
    const answer = await fx.secondaryCall('GET', 'pill.state');
    assert.equal(answer.ok, true);
    const pill = pillSchema.nullable().parse(answer.ok ? answer.data : undefined);
    if ((pill !== null) === wanted) return pill;
    await sleep(10);
  }
  return assert.fail(`The pill never became ${wanted ? 'visible' : 'empty'}`);
}

void test('a Pomodoro running on the server shows on the PC, and goes when it is paused or stopped', async (t) => {
  const fx = await startNodePairFixture(t);
  await pillOn(fx, false);

  assert.equal((await fx.primaryCall('POST', 'pomodoro.start')).ok, true);
  const running = await pillOn(fx, true);
  assert.equal(running?.icon, 'timer');
  assert.equal(running?.text, 'Concentrazione');
  assert.equal(running?.totalMs, 25 * 60_000);
  assert.ok(Math.abs((running?.endsAtMs ?? 0) - Date.now() - 25 * 60_000) < 5_000);

  assert.equal((await fx.primaryCall('POST', 'pomodoro.pause')).ok, true);
  await pillOn(fx, false);
  assert.equal((await fx.primaryCall('POST', 'pomodoro.resume')).ok, true);
  await pillOn(fx, true);
  assert.equal((await fx.primaryCall('POST', 'pomodoro.stop')).ok, true);
  await pillOn(fx, false);
});

void test('a PC that connects later gets the running Pomodoro', async (t) => {
  const fx = await startNodePairFixture(t);
  await fx.stopSecondary();
  assert.equal((await fx.primaryCall('POST', 'pomodoro.start')).ok, true);
  await fx.startSecondary();
  await pillOn(fx, true);
});

void test('only the PC itself reads the pill', async (t) => {
  const fx = await startNodePairFixture(t);
  const refused = await fx.secondaryCall('GET', 'pill.state', undefined, { remoteAddress: '192.0.2.7' });
  assert.equal(refused.ok, false);
});
