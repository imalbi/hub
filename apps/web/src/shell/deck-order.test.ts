import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderDeck, readDeckOrder, rememberDeckOrder } from './deck-order.ts';
const tile = (id: string) => ({ id, count: 1 });
const pages = [
  { id: 'desk', tiles: [tile('a'), tile('b')] },
  { id: 'system', tiles: [{ ...tile('monitors'), locked: true }, tile('c')] },
];
void test('local order moves between pages, rejects duplicates/unknown ids and keeps monitors on Sistema', () => {
  assert.deepEqual(
    orderDeck(pages, { desk: ['c', 'b', 'b', 'unknown', 'monitors'], system: ['a'] }).map((p) =>
      p.tiles.map((t) => t.id),
    ),
    [
      ['c', 'b'],
      ['monitors', 'a'],
    ],
  );
  assert.deepEqual(orderDeck(pages, {}), pages);
  assert.deepEqual(readDeckOrder('broken'), {});
  assert.deepEqual(readDeckOrder('{"desk":[1],"system":["c"]}'), { system: ['c'] });
});
void test('new tiles remain accessible, unavailable ids survive saving and overflow stays bounded', () => {
  const saved = { desk: ['missing', 'b'] };
  const ordered = orderDeck(pages, saved);
  assert.deepEqual(
    ordered[0].tiles.map((t) => t.id),
    ['b', 'a'],
  );
  assert.ok(rememberDeckOrder(saved, ordered).desk.includes('missing'));
  const crowded = [{ id: 'desk', tiles: Array.from({ length: 25 }, (_, i) => tile(String(i))) }];
  const result = orderDeck(crowded, {});
  assert.equal(result.flatMap((p) => p.tiles).length, 25);
  assert.ok(result.every((p) => p.tiles.length <= 12));
});

void test('overflow accounts for every monitor cell and keeps the reserved group on Sistema', () => {
  const monitors = { id: 'monitors', count: 3, locked: true };
  const defaults = [
    { id: 'desk', tiles: Array.from({ length: 12 }, (_, i) => tile(`desk-${i}`)) },
    { id: 'system', tiles: [monitors, ...Array.from({ length: 9 }, (_, i) => tile(`system-${i}`))] },
  ];
  const result = orderDeck(defaults, { system: defaults[0].tiles.map((t) => t.id) });
  assert.equal(result.find((p) => p.id === 'system')?.tiles[0], monitors);
  assert.equal(result.flatMap((p) => p.tiles).length, 22);
  assert.ok(result.every((p) => p.tiles.reduce((sum, t) => sum + t.count, 0) <= 12));
});
