import assert from 'node:assert/strict';
import test from 'node:test';
import { createDraftStore } from '../../lib/drafts.ts';
import { dropEmptied, overlay, type Kept } from './field-draft.ts';

type Form = { title: string; day: string };

void test('an edit stays on top until the saved field under it changes', () => {
  const kept: Kept<Form> = { base: { title: 'A', day: '2026-11-15' }, value: { title: 'B', day: '2026-11-20' } };
  assert.deepEqual(overlay({ title: 'A', day: '2026-11-15' }, kept), { title: 'B', day: '2026-11-20' });
  assert.deepEqual(overlay({ title: 'A', day: '2026-11-18' }, kept), { title: 'B', day: '2026-11-18' });
});

void test('only a name typed and then emptied drops the draft', () => {
  const store = createDraftStore<Kept<Form>>();
  store.set('new', { base: {}, value: { day: '2026-11-20' } });
  dropEmptied(store, 'new', ['title']);
  assert.ok(store.get('new'));
  store.set('new', { base: {}, value: { title: ' ', day: '2026-11-20' } });
  dropEmptied(store, 'new', ['title']);
  assert.equal(store.get('new'), undefined);
});
