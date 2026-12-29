import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dialKeyMinutes, dialProgress, pointerAngle, snapDialMinutes, startDialDrag, stepDialDrag } from './dial.ts';

void test('pointerAngle maps clock positions to degrees clockwise from twelve', () => {
  const rect = { x: 100, y: 200, width: 200, height: 200 };
  assert.equal(Math.round(pointerAngle(200, 200, rect)), 0);
  assert.equal(Math.round(pointerAngle(300, 300, rect)), 90);
  assert.equal(Math.round(pointerAngle(200, 400, rect)), 180);
  assert.equal(Math.round(pointerAngle(100, 300, rect)), 270);
});

void test('startDialDrag keeps presses near twelve on the nearest end of the hour', () => {
  assert.equal(startDialDrag(50, 240), 40);
  assert.equal(startDialDrag(50, 30), 65);
  assert.equal(startDialDrag(65, 330), 55);
  assert.equal(startDialDrag(60, 0), 60);
  assert.equal(startDialDrag(5, 330), 5);
  assert.equal(startDialDrag(1435, 30), 1440);
});

void test('stepDialDrag crosses twelve in both directions, spans multiple turns, and respects bounds', () => {
  assert.equal(Math.round(stepDialDrag(58, 348, 12)), 62);
  assert.equal(Math.round(stepDialDrag(62, 12, 348)), 58);

  let raw = 50;
  let angle = 300;
  for (let i = 0; i < 6; i++) {
    const next = (angle + 90) % 360;
    raw = stepDialDrag(raw, angle, next);
    angle = next;
  }
  assert.equal(raw, 140);

  assert.equal(stepDialDrag(6, 36, 0), 5);
  assert.equal(stepDialDrag(1438, 0, 36), 1440);
});

void test('snapDialMinutes rounds to five minute steps within bounds', () => {
  assert.equal(snapDialMinutes(0.1), 5);
  assert.equal(snapDialMinutes(37.4), 35);
  assert.equal(snapDialMinutes(37.6), 40);
  assert.equal(snapDialMinutes(1442), 1440);
});

void test('dialProgress wraps each hour and keeps full hours filled', () => {
  assert.equal(dialProgress(0), 0);
  assert.equal(dialProgress(0.1), 0.1 / 60);
  assert.equal(dialProgress(40), 40 / 60);
  assert.equal(dialProgress(60), 1);
  assert.equal(dialProgress(65), 5 / 60);
  assert.equal(dialProgress(120), 1);
  assert.equal(dialProgress(1440), 1);
});

void test('dialKeyMinutes handles arrows, page keys, Home, bounds, and unknown keys', () => {
  assert.equal(dialKeyMinutes(50, 'ArrowRight'), 55);
  assert.equal(dialKeyMinutes(50, 'ArrowUp'), 55);
  assert.equal(dialKeyMinutes(50, 'ArrowLeft'), 45);
  assert.equal(dialKeyMinutes(50, 'ArrowDown'), 45);
  assert.equal(dialKeyMinutes(50, 'PageUp'), 65);
  assert.equal(dialKeyMinutes(50, 'PageDown'), 35);
  assert.equal(dialKeyMinutes(90, 'Home'), 5);
  assert.equal(dialKeyMinutes(5, 'ArrowDown'), 5);
  assert.equal(dialKeyMinutes(1435, 'PageUp'), 1440);
  assert.equal(dialKeyMinutes(42, 'ArrowUp'), 45);
  assert.equal(dialKeyMinutes(42, 'ArrowDown'), 40);
  assert.equal(dialKeyMinutes(0.1, 'ArrowUp'), 5);
  assert.equal(dialKeyMinutes(50, 'Enter'), null);
});
