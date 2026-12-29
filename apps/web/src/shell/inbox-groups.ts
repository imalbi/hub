export type InboxItemSummary = {
  id: number;
  writer: string;
  createdAt: string;
  readAt: string | null;
};

export type InboxReplySummary = {
  action?: string;
  link?: string;
  undoAction?: string;
};

export type InboxRepliableItem = {
  replies: readonly InboxReplySummary[] | null;
  outcome: string | null;
};

/** True when an open inbox item can be answered safely from the list (every action reply has an undoAction). */
export function canReplyFromRow(item: InboxRepliableItem): boolean {
  if (item.outcome !== null) return false;
  if (!item.replies || item.replies.length === 0) return false;
  return item.replies.every((reply) => !reply.action || Boolean(reply.undoAction?.trim()));
}

export type WriterThreadGroup<T extends InboxItemSummary = InboxItemSummary> = {
  writer: string;
  latest: T;
  latestMs: number;
  unread: number;
};

/** Returns the server unread count for a writer when available, otherwise counts loaded unread items. */
export function writerUnreadCount(
  writer: string,
  items: readonly InboxItemSummary[],
  unreadByWriter?: Readonly<Record<string, number>>,
): number {
  if (unreadByWriter) return unreadByWriter[writer] ?? 0;
  let count = 0;
  for (const item of items) {
    if (item.writer === writer && item.readAt === null) count += 1;
  }
  return count;
}

/** Groups flat inbox items into one thread summary per writer sorted newest item first. */
export function groupInboxByWriter<T extends InboxItemSummary>(
  items: readonly T[],
  unreadByWriter?: Readonly<Record<string, number>>,
): WriterThreadGroup<T>[] {
  const byWriter = new Map<string, { latest: T; latestMs: number; unread: number }>();
  for (const item of items) {
    const ms = new Date(item.createdAt).getTime();
    const existing = byWriter.get(item.writer);
    const isUnread = item.readAt === null;
    if (!existing) {
      byWriter.set(item.writer, { latest: item, latestMs: ms, unread: isUnread ? 1 : 0 });
      continue;
    }
    if (isUnread) existing.unread += 1;
    if (ms > existing.latestMs || (ms === existing.latestMs && item.id > existing.latest.id)) {
      existing.latest = item;
      existing.latestMs = ms;
    }
  }
  return [...byWriter.entries()]
    .map(([writer, entry]) => ({
      writer,
      latest: entry.latest,
      latestMs: entry.latestMs,
      unread: unreadByWriter ? (unreadByWriter[writer] ?? 0) : entry.unread,
    }))
    .toSorted((a, b) => b.latestMs - a.latestMs || b.latest.id - a.latest.id);
}
