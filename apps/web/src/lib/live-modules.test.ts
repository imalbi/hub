import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { PAGE_ID, pageHeader, refreshModules } from './live-modules.ts';

async function watched(queryKey: unknown[]) {
  const client = new QueryClient();
  let reads = 0;
  const observer = new QueryObserver(client, { queryKey, queryFn: () => ++reads, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  // A change during the first read ever is answered by that read; here the data is already on screen.
  await new Promise((resolve) => setImmediate(resolve));
  return { client, reads: () => reads, stale: () => client.getQueryState(queryKey)?.isInvalidated, stop };
}

void test('a change reads again the open queries of a live module, once', async () => {
  const calendar = await watched([['calendar', 'range']]);
  await refreshModules(calendar.client, ['calendar'], { hidden: false });
  assert.equal(calendar.reads(), 2);
  calendar.stop();
});

void test('other modules and searches are left alone', async () => {
  for (const key of [[['notes', 'list']], [['calendar', 'search']]]) {
    const query = await watched(key);
    await refreshModules(query.client, ['calendar', 'notes'], { hidden: false });
    assert.equal(query.reads(), 1);
    query.stop();
  }
});

void test('a hidden page reads nothing and keeps the queries stale', async () => {
  const calendar = await watched([['calendar', 'range']]);
  await refreshModules(calendar.client, ['calendar'], { hidden: true });
  assert.equal(calendar.reads(), 1);
  assert.equal(calendar.stale(), true);
  calendar.stop();
});

void test('only calls that are all of a live module name the page', () => {
  assert.deepEqual(pageHeader([{ path: 'calendar.add' }]), { 'x-hub-page': PAGE_ID });
  assert.deepEqual(pageHeader([{ path: 'calendar.add' }, { path: 'extraction.apply' }]), {});
  assert.deepEqual(pageHeader([{ path: 'assistant.ask' }]), {});
});
