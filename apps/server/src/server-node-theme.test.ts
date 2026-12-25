import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

type Pair = Awaited<ReturnType<typeof startNodePairFixture>>;

async function choiceOn(call: Pair['primaryCall']) {
  const answer = await call('GET', 'theme.choice');
  return answer.ok ? answer.data : 'refused';
}

const moss = { id: 'moss', name: 'Muschio' };

void test('the shared theme lives on the PC: the server reads and changes the same one', async (t) => {
  const fx = await startNodePairFixture(t);
  assert.deepEqual(await choiceOn(fx.secondaryCall), null);

  assert.equal((await fx.secondaryCall('POST', 'theme.choose', { choice: moss })).ok, true);
  assert.deepEqual(await choiceOn(fx.primaryCall), moss);

  const paper = { id: 'paper', name: 'Chiaro' };
  assert.equal((await fx.primaryCall('POST', 'theme.choose', { choice: paper })).ok, true);
  assert.deepEqual(await choiceOn(fx.secondaryCall), paper);

  await fx.stopSecondary();
  assert.equal(await choiceOn(fx.primaryCall), 'refused');
  await fx.startSecondary();
  assert.deepEqual(await choiceOn(fx.secondaryCall), paper);
});
