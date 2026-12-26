import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDraftStore } from './drafts.ts';

void test('a draft stays under its own key until it is cleared, and says when it changes', () => {
  const store = createDraftStore<{ text: string }>();
  let changes = 0;
  const stop = store.subscribe(() => changes++);
  store.set('mail:1', { text: 'Ciao' });
  store.set('mail:2', { text: 'Altro' });
  assert.deepEqual(store.get('mail:1'), { text: 'Ciao' });
  store.clear('mail:1');
  store.clear('mail:1');
  assert.equal(store.get('mail:1'), undefined);
  assert.deepEqual(store.get('mail:2'), { text: 'Altro' });
  assert.equal(changes, 3);
  stop();
  store.clear('mail:2');
  assert.equal(changes, 3);
});
