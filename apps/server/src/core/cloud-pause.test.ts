import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLOUD_PAUSE_BASE_MS,
  CLOUD_PAUSE_MAX_MS,
  initialCloudPause,
  isCloudPaused,
  nextCloudPause,
} from './cloud-pause.ts';

void test('initial cloud pause state is not paused', () => {
  assert.equal(isCloudPaused(initialCloudPause, 1_000_000), false);
});

void test('429 pauses for 60 s, doubles on probe failures up to 480 s, and resets on ok', () => {
  const t0 = 1_000_000;
  const p1 = nextCloudPause(initialCloudPause, t0, '429');
  assert.equal(p1.until, t0 + CLOUD_PAUSE_BASE_MS);
  assert.equal(isCloudPaused(p1, t0 + 59_999), true);
  assert.equal(isCloudPaused(p1, t0 + 60_000), false);

  const t1 = t0 + 60_000;
  const p2 = nextCloudPause(p1, t1, '429');
  assert.equal(p2.until, t1 + 120_000);

  const t2 = t1 + 120_000;
  const p3 = nextCloudPause(p2, t2, '429');
  assert.equal(p3.until, t2 + 240_000);

  const t3 = t2 + 240_000;
  const p4 = nextCloudPause(p3, t3, '429');
  assert.equal(p4.until, t3 + CLOUD_PAUSE_MAX_MS);

  const t4 = t3 + CLOUD_PAUSE_MAX_MS;
  const p5 = nextCloudPause(p4, t4, '429');
  assert.equal(p5.until, t4 + CLOUD_PAUSE_MAX_MS);

  const reset = nextCloudPause(p5, t4 + 10, 'ok');
  assert.deepEqual(reset, initialCloudPause);
  assert.equal(isCloudPaused(reset, t4 + 10), false);

  const p6 = nextCloudPause(reset, t4 + 20, '429');
  assert.equal(p6.until, t4 + 20 + CLOUD_PAUSE_BASE_MS);
});
