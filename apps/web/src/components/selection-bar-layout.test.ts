import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendQuotedDraft, placeSelectionBar, selectionLines, truncateNoteText } from './selection-bar-layout.ts';

void test('selectionLines returns null for empty or degenerate rects', () => {
  assert.equal(selectionLines([]), null);
  assert.equal(selectionLines([{ left: 10, top: 10, right: 10, bottom: 20 }]), null);
  assert.equal(selectionLines([{ left: 10, top: 10, right: 20, bottom: 10 }]), null);
});

void test('selectionLines merges inline fragments on the first and last lines', () => {
  const lines = selectionLines([
    { left: 100, top: 200, right: 160, bottom: 220 },
    { left: 160, top: 201, right: 240, bottom: 219 },
    { left: 50, top: 224, right: 300, bottom: 244 },
    { left: 50, top: 248, right: 120, bottom: 268 },
    { left: 120, top: 249, right: 190, bottom: 267 },
  ]);
  assert.deepEqual(lines, {
    first: { left: 100, top: 200, right: 240, bottom: 220 },
    last: { left: 50, top: 248, right: 190, bottom: 268 },
  });
});

const bounds = { left: 100, top: 100, right: 900, bottom: 700 };
const bar = { width: 320, height: 48 };

void test('placeSelectionBar places 8px above the first selected line centered on it', () => {
  const placed = placeSelectionBar(
    {
      first: { left: 400, top: 300, right: 600, bottom: 320 },
      last: { left: 400, top: 340, right: 520, bottom: 360 },
    },
    bar,
    bounds,
  );
  assert.deepEqual(placed, { left: 500, top: 292, side: 'top' });
});

void test('placeSelectionBar clamps horizontally inside the text edges', () => {
  const leftEdge = placeSelectionBar(
    {
      first: { left: 110, top: 300, right: 150, bottom: 320 },
      last: { left: 110, top: 300, right: 150, bottom: 320 },
    },
    bar,
    bounds,
  );
  assert.equal(leftEdge?.left, 260);
  const rightEdge = placeSelectionBar(
    {
      first: { left: 860, top: 300, right: 890, bottom: 320 },
      last: { left: 860, top: 300, right: 890, bottom: 320 },
    },
    bar,
    bounds,
  );
  assert.equal(rightEdge?.left, 740);
});

void test('placeSelectionBar flips 8px below the last selected line when there is no room above', () => {
  const placed = placeSelectionBar(
    {
      first: { left: 400, top: 120, right: 600, bottom: 140 },
      last: { left: 400, top: 148, right: 500, bottom: 168 },
    },
    bar,
    bounds,
  );
  assert.deepEqual(placed, { left: 500, top: 176, side: 'bottom' });
});

void test('placeSelectionBar returns null when scrolled completely out of vertical bounds', () => {
  assert.equal(
    placeSelectionBar(
      {
        first: { left: 400, top: 40, right: 600, bottom: 60 },
        last: { left: 400, top: 68, right: 500, bottom: 88 },
      },
      bar,
      bounds,
    ),
    null,
  );
  assert.equal(
    placeSelectionBar(
      {
        first: { left: 400, top: 710, right: 600, bottom: 730 },
        last: { left: 400, top: 738, right: 500, bottom: 758 },
      },
      bar,
      bounds,
    ),
    null,
  );
});

void test('truncateNoteText keeps text up to 280 characters unchanged', () => {
  const text = 'a'.repeat(280);
  assert.equal(truncateNoteText(`  ${text}  `), text);
});

void test('truncateNoteText cuts longer text to 280 characters including ellipsis', () => {
  const text = 'b'.repeat(320);
  const out = truncateNoteText(text);
  assert.equal(out.length, 280);
  assert.equal(out.endsWith('...'), true);
  assert.equal(out, `${'b'.repeat(277)}...`);
});

void test('appendQuotedDraft wraps quote in guillemets with trailing newline when draft is empty', () => {
  assert.equal(appendQuotedDraft('', '  turni notturni  '), '«turni notturni»\n');
});

void test('appendQuotedDraft keeps what the owner already typed', () => {
  assert.equal(appendQuotedDraft('Cosa significa:', 'turni notturni'), 'Cosa significa:\n«turni notturni»\n');
  assert.equal(appendQuotedDraft('Cosa significa:\n', 'turni notturni'), 'Cosa significa:\n«turni notturni»\n');
});
