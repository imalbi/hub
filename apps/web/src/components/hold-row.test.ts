import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { HOLD_LIGHT_MS, HOLD_MOVE_PX, HOLD_OPEN_MS, holdMoved, isLeftEdge } from './use-hold-row.ts';

void test('hold gesture timing and threshold constants match the approved board', () => {
  assert.equal(HOLD_LIGHT_MS, 120);
  assert.equal(HOLD_OPEN_MS, 500);
  assert.equal(HOLD_MOVE_PX, 7);
});

void test('holdMoved cancels at 7 px distance in any direction', () => {
  assert.equal(holdMoved(0, 0), false);
  assert.equal(holdMoved(6.9, 0), false);
  assert.equal(holdMoved(0, -6.9), false);
  assert.equal(holdMoved(7, 0), true);
  assert.equal(holdMoved(0, -7), true);
  assert.equal(holdMoved(5, 5), true);
  assert.equal(holdMoved(4, 4), false);
});

void test('isLeftEdge guards gestures starting within 24 px of the left edge', () => {
  assert.equal(isLeftEdge(0), true);
  assert.equal(isLeftEdge(23.9), true);
  assert.equal(isLeftEdge(24), false);
  assert.equal(isLeftEdge(120), false);
});

void test('.hold-row disables iOS callout and text selection in index.css', () => {
  const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
  const block = css.match(/\.hold-row\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(block, /-webkit-touch-callout:\s*none;/);
  assert.match(block, /-webkit-user-select:\s*none;/);
  assert.match(block, /\buser-select:\s*none;/);
});
