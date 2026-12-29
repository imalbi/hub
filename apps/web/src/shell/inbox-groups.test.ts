import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canReplyFromRow, groupInboxByWriter, writerUnreadCount } from './inbox-groups.ts';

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

void test('canReplyFromRow allows only open items where every action reply has an undoAction', () => {
  // Undoable action replies.
  assert.equal(
    canReplyFromRow({
      outcome: null,
      replies: [
        { action: 'notes.remove', undoAction: 'notes.restore' },
        { action: 'notes.edit', undoAction: 'notes.edit' },
      ],
    }),
    true,
  );

  // Action reply without undoAction (alone, paired with an undoable reply, or paired with a link).
  assert.equal(
    canReplyFromRow({
      outcome: null,
      replies: [{ action: 'notes.remove' }],
    }),
    false,
  );
  assert.equal(
    canReplyFromRow({
      outcome: null,
      replies: [{ action: 'notes.remove', undoAction: 'notes.restore' }, { action: 'notes.edit' }],
    }),
    false,
  );
  assert.equal(
    canReplyFromRow({
      outcome: null,
      replies: [{ action: 'notes.remove', link: '/desk/notes' }],
    }),
    false,
  );

  // Link plus undoable action (separate replies and combined on one reply).
  assert.equal(
    canReplyFromRow({
      outcome: null,
      replies: [{ link: '/desk/notes' }, { action: 'notes.remove', undoAction: 'notes.restore' }],
    }),
    true,
  );
  assert.equal(
    canReplyFromRow({
      outcome: null,
      replies: [{ link: '/desk/notes', action: 'notes.remove', undoAction: 'notes.restore' }],
    }),
    true,
  );
  assert.equal(
    canReplyFromRow({
      outcome: null,
      replies: [{ link: '/desk/notes' }],
    }),
    true,
  );

  // Already answered.
  assert.equal(
    canReplyFromRow({
      outcome: 'Fatto alle 10:15',
      replies: [{ action: 'notes.remove', undoAction: 'notes.restore' }],
    }),
    false,
  );

  // No replies.
  assert.equal(canReplyFromRow({ outcome: null, replies: null }), false);
  assert.equal(canReplyFromRow({ outcome: null, replies: [] }), false);
});
