import assert from 'node:assert/strict';
import { test } from 'node:test';
import { phoneMenuZones } from './phone-menu.ts';

void test('the phone menu keeps its order and leaves out the first pages and the desk-only ones', () => {
  const zones = ['overview', 'media', 'system', 'devices', 'work', 'messages', 'calendar', 'studio', 'settings'];
  assert.deepEqual(
    phoneMenuZones(zones.map((id) => ({ id }))).map((zone) => zone.id),
    ['media', 'devices', 'studio', 'settings'],
  );
});
