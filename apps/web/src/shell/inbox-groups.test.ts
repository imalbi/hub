import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupInboxByWriter, writerUnreadCount } from './inbox-groups.ts';

void test('Plan 237 A3: thread unread counts come from server unreadByWriter when provided', () => {
  const items = [
    { id: 1, writer: 'lavoro', createdAt: '2026-12-21T09:00:00.000Z', readAt: '2026-12-21T09:00:00.000Z' },
    { id: 2, writer: 'backup', createdAt: '2026-12-21T08:00:00.000Z', readAt: null },
  ];

  const groups = groupInboxByWriter(items, { lavoro: 4 });
  assert.equal(groups.find((g) => g.writer === 'lavoro')?.unread, 4);
  assert.equal(groups.find((g) => g.writer === 'backup')?.unread, 0);
  assert.equal(writerUnreadCount('lavoro', items, { lavoro: 4 }), 4);
  assert.equal(writerUnreadCount('backup', items, { lavoro: 4 }), 0);

  // Without server counts, falls back to loaded unread items.
  const fallbackGroups = groupInboxByWriter(items);
  assert.equal(fallbackGroups.find((g) => g.writer === 'lavoro')?.unread, 0);
  assert.equal(fallbackGroups.find((g) => g.writer === 'backup')?.unread, 1);
  assert.equal(writerUnreadCount('lavoro', items), 0);
  assert.equal(writerUnreadCount('backup', items), 1);
});
