import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allAwake } from './awake.ts';

const peers = (...list: [string, boolean][]) => ({ peers: list.map(([nodeId, online]) => ({ nodeId, online })) });

void test('a wake is pointless only when every target is known to be online', () => {
  assert.equal(allAwake(['pc-main'], peers(['pc-main', true])), true);
  assert.equal(allAwake(['pc-main'], peers(['pc-main', false])), false);
  assert.equal(allAwake(['pc-main'], undefined), false);
  assert.equal(allAwake(['pc-main'], peers()), false);
  // Another node being on says nothing about the target.
  assert.equal(allAwake(['pc-main'], peers(['laptop', true])), false);
  assert.equal(allAwake(['pc-main', 'pc-lab'], peers(['pc-main', true])), false);
  assert.equal(allAwake([], peers(['pc-main', true])), false);
});
