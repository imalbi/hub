import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import {
  DEFAULT_STALE_TIME_MS,
  REGISTRY_LIST_QUERY_KEY,
  REGISTRY_LIST_STALE_TIME_MS,
  answerMayHaveWritten,
  refreshAfterAction,
  shouldInvalidateAfterAction,
} from './refresh-after-action.ts';

void test('query defaults apply 30 s globally and 5 min for registry.list', () => {
  assert.equal(DEFAULT_STALE_TIME_MS, 30_000);
  assert.equal(REGISTRY_LIST_STALE_TIME_MS, 5 * 60_000);

  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: DEFAULT_STALE_TIME_MS } },
  });
  client.setQueryDefaults(REGISTRY_LIST_QUERY_KEY, { staleTime: REGISTRY_LIST_STALE_TIME_MS });

  const registryOptions = client.defaultQueryOptions({
    queryKey: [['registry', 'list'], { type: 'query' }],
  });
  const otherOptions = client.defaultQueryOptions({
    queryKey: [['calendar', 'range'], { input: { from: '2026-11-01', to: '2026-11-30' }, type: 'query' }],
  });

  assert.equal(registryOptions.staleTime, 5 * 60_000);
  assert.equal(otherOptions.staleTime, 30_000);
});

void test('shouldInvalidateAfterAction skips registry.list and record or module searches', () => {
  assert.equal(shouldInvalidateAfterAction([['registry', 'list']]), false);
  assert.equal(shouldInvalidateAfterAction([['registry', 'list'], { type: 'query' }]), false);
  assert.equal(shouldInvalidateAfterAction(['palette-records', 'mail-messages', 'fattura']), false);
  assert.equal(shouldInvalidateAfterAction(['palette-records']), false);
  assert.equal(
    shouldInvalidateAfterAction([['weather'], ['search'], { input: { q: 'Torino' }, type: 'query' }]),
    false,
  );
  assert.equal(shouldInvalidateAfterAction([['music'], ['search'], { input: { q: 'bach' }, type: 'query' }]), false);
  assert.equal(
    shouldInvalidateAfterAction([['music'], ['searchPlaylists'], { input: { q: 'focus' }, type: 'query' }]),
    false,
  );
  assert.equal(shouldInvalidateAfterAction([['relazioni'], ['search'], { input: { q: 'm' }, type: 'query' }]), false);
  assert.equal(
    shouldInvalidateAfterAction([['mail'], ['searchRecords'], { input: { q: 'inv' }, type: 'query' }]),
    false,
  );
  assert.equal(
    shouldInvalidateAfterAction([['lavoro', 'searchRecords', 'postings'], { input: { q: 'dev' }, type: 'query' }]),
    false,
  );
  assert.equal(
    shouldInvalidateAfterAction([['study', 'searchRecords'], { input: { q: 'analisi' }, type: 'query' }]),
    false,
  );
});

void test('shouldInvalidateAfterAction keeps regular data, note lookups, conversation, and mail inbox', () => {
  assert.equal(shouldInvalidateAfterAction([['calendar', 'range'], { type: 'query' }]), true);
  assert.equal(shouldInvalidateAfterAction([['devices', 'list'], { type: 'query' }]), true);
  assert.equal(shouldInvalidateAfterAction([['notes', 'list'], { type: 'query' }]), true);
  assert.equal(shouldInvalidateAfterAction(['note-record', 'study-days', '1']), true);
  assert.equal(shouldInvalidateAfterAction([['assistant', 'conversation'], { type: 'query' }]), true);
  assert.equal(shouldInvalidateAfterAction([['mail'], ['inbox'], { type: 'infinite' }]), true);
});

void test('refreshAfterAction invalidates only non-excluded queries', async () => {
  const client = new QueryClient();
  const keys = [
    [['calendar', 'range'], { type: 'query' }],
    [['assistant', 'conversation'], { type: 'query' }],
    ['note-record', 'study-days', '1'],
    [['registry', 'list'], { type: 'query' }],
    ['palette-records', 'mail-messages', 'test'],
    [['weather'], ['search'], { input: { q: 'torino' }, type: 'query' }],
    [['music'], ['searchPlaylists'], { input: { q: 'calm' }, type: 'query' }],
  ] as const;

  for (const key of keys) {
    client.setQueryData(key, { ok: true });
  }

  await refreshAfterAction(client);

  const invalidated = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated;
  assert.equal(invalidated(keys[0]), true);
  assert.equal(invalidated(keys[1]), true);
  assert.equal(invalidated(keys[2]), true);
  assert.equal(invalidated(keys[3]), false);
  assert.equal(invalidated(keys[4]), false);
  assert.equal(invalidated(keys[5]), false);
  assert.equal(invalidated(keys[6]), false);
});

void test('answerMayHaveWritten returns false for empty, query-only, and non-done steps', () => {
  const registry = new Map<string, { kind: string }>([
    ['jobs.output', { kind: 'query' }],
    ['notes.add', { kind: 'mutation' }],
  ]);

  assert.equal(answerMayHaveWritten(null, registry), false);
  assert.equal(answerMayHaveWritten(undefined, registry), false);
  assert.equal(answerMayHaveWritten({ steps: [] }, registry), false);
  assert.equal(answerMayHaveWritten({ steps: [{ path: 'jobs.output', status: 'done' }] }, registry), false);
  assert.equal(
    answerMayHaveWritten(
      {
        steps: [
          { path: 'notes.add', status: 'awaiting confirmation' },
          { path: 'notes.add', status: 'refused' },
          { path: 'jobs.output', status: 'failed' },
          { path: 'notes.add', status: 'skipped' },
        ],
      },
      registry,
    ),
    false,
  );
});

void test('answerMayHaveWritten returns true for mutations, mixed steps, unknown paths, and unknown statuses', () => {
  const registry = new Map<string, { kind: string }>([
    ['jobs.output', { kind: 'query' }],
    ['notes.add', { kind: 'mutation' }],
  ]);

  assert.equal(answerMayHaveWritten({ steps: [{ path: 'notes.add', status: 'done' }] }, registry), true);
  assert.equal(
    answerMayHaveWritten(
      {
        steps: [
          { path: 'jobs.output', status: 'done' },
          { path: 'notes.add', status: 'done' },
        ],
      },
      registry,
    ),
    true,
  );
  assert.equal(answerMayHaveWritten({ steps: [{ path: 'notes.add', status: 'failed' }] }, registry), true);
  assert.equal(answerMayHaveWritten({ steps: [{ path: 'custom.unknown', status: 'done' }] }, registry), true);
  assert.equal(answerMayHaveWritten({ steps: [{ path: 'jobs.output', status: 'done' }] }), true);
  assert.equal(answerMayHaveWritten({ steps: [{ path: 'jobs.output', status: 'partial' }] }, registry), true);
});
