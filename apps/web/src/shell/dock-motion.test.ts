import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOCK_SPRING, highlightDuration } from './dock-motion.ts';

// Replaces an e2e that timed the highlight's frames: that measure moved with machine load and failed verify runs.
void test('the highlight takes longer the farther it jumps, and one chip keeps the spring duration', () => {
  assert.ok(Math.abs(highlightDuration(1) - DOCK_SPRING.duration) < 1e-9);
  assert.ok(Math.abs(highlightDuration(0) - DOCK_SPRING.duration) < 1e-9);
  assert.ok(highlightDuration(2) > highlightDuration(1) + 0.1);
  assert.ok(highlightDuration(4) > highlightDuration(2));
});
