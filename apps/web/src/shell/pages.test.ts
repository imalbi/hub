import assert from 'node:assert/strict';
import { test } from 'node:test';
import { placeDeckTiles } from './pages.ts';

void test('unpositioned tiles use the last page with enough rendered space, or create a page', () => {
  const pages = [
    { id: 'desk', label: 'Desk', tiles: ['a'], count: 11 },
    { id: 'system', label: 'System', tiles: ['monitors'], count: 12 },
  ];
  const deck = { id: 'hello', label: 'Hello', tiles: ['hello'] };
  assert.deepEqual(
    placeDeckTiles(pages, deck).map((page) => page.tiles),
    [['a', 'hello'], ['monitors']],
  );
  assert.deepEqual(
    placeDeckTiles(
      pages.map((page) => ({ ...page, count: 12 })),
      deck,
    ).map((page) => page.id),
    ['desk', 'system', 'hello'],
  );
  assert.deepEqual(pages[0].tiles, ['a']);
});

void test("a module's tiles stay together on one page", () => {
  const pages = [
    { id: 'desk', label: 'Desk', tiles: ['a'], count: 10 },
    { id: 'system', label: 'System', tiles: ['monitors'], count: 11 },
  ];
  const deck = { id: 'hello', label: 'Hello', tiles: ['one', 'two'] };
  assert.deepEqual(
    placeDeckTiles(pages, deck).map((page) => page.tiles),
    [['a', 'one', 'two'], ['monitors']],
  );
});

void test('tiles go before the tail, so the holds stay last', () => {
  const pages = [{ id: 'system', label: 'System', tiles: ['power', 'suspend', 'reboot', 'off'], count: 4, tail: 3 }];
  assert.deepEqual(placeDeckTiles(pages, { id: 'hello', label: 'Hello', tiles: ['hello'] })[0].tiles, [
    'power',
    'hello',
    'suspend',
    'reboot',
    'off',
  ]);
});

void test('unpositioned tiles skip an own page even when it has room', () => {
  const deck = { id: 'study', label: 'Study', tiles: ['study'] };
  const withRoom = [
    { id: 'desk', label: 'Desk', tiles: ['a'], count: 12 },
    { id: 'system', label: 'System', tiles: ['power', 'off'], count: 2, tail: 1 },
    { id: 'display', label: 'Monitor', tiles: ['pc'], count: 1, own: true },
  ];
  assert.deepEqual(
    placeDeckTiles(withRoom, deck).map((page) => ({ id: page.id, tiles: page.tiles })),
    [
      { id: 'desk', tiles: ['a'] },
      { id: 'system', tiles: ['power', 'study', 'off'] },
      { id: 'display', tiles: ['pc'] },
    ],
  );
  const full = withRoom.map((page) => (page.own ? page : { ...page, count: 12 }));
  assert.deepEqual(
    placeDeckTiles(full, deck).map((page) => ({ id: page.id, tiles: page.tiles })),
    [
      { id: 'desk', tiles: ['a'] },
      { id: 'system', tiles: ['power', 'off'] },
      { id: 'display', tiles: ['pc'] },
      { id: 'study', tiles: ['study'] },
    ],
  );
});
