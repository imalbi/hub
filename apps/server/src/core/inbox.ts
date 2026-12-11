import { TRPCError } from '@trpc/server';
import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/index.ts';
import { agentResults } from '../db/schema.ts';
import { createLiveHub } from './live.ts';
import { ownerProcedure, router } from './trpc.ts';

export const INBOX_TITLE_MAX = 120;
export const INBOX_SUMMARY_MAX = 600;
export const INBOX_WRITER_MAX = 40;
export const INBOX_LINK_MAX = 512;
export const INBOX_MAX_ROWS = 500;
export const INBOX_RETENTION_DAYS = 30;
export const INBOX_DEFAULT_LIMIT = 100;

export type InboxItem = {
  id: number;
  writer: string;
  createdAt: string;
  readAt: string | null;
  title: string;
  summary: string;
  link: string | null;
};

export type InboxState = {
  unreadCount: number;
  items: InboxItem[];
};

export type InboxWriteInput = {
  writer: string;
  title: string;
  summary: string;
  link?: string | null;
  dedupeKey?: string | null;
  createdAt?: Date;
  readAt?: Date | null;
};

/** Narrow write capability passed to core producers without exposing database access. */
export type InboxWriter = {
  write: (input: InboxWriteInput) => InboxItem | null;
};

export type ModuleInboxWriteInput = Omit<InboxWriteInput, 'writer'>;

/** Narrow write capability passed to modules with the writer name fixed to the module's own name. */
export type ModuleInboxWriter = {
  write: (input: ModuleInboxWriteInput) => InboxItem | null;
};

/** Fixes `writer` after spreading so a module cannot write as another writer. */
export function scopeInboxWriter(writer: InboxWriter, name: string): ModuleInboxWriter {
  return {
    write: (input) => writer.write({ ...input, writer: name }),
  };
}

type AgentResultRow = typeof agentResults.$inferSelect;

function toInboxItem(row: AgentResultRow): InboxItem {
  return {
    id: row.id,
    writer: row.writer,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt ? row.readAt.toISOString() : null,
    title: row.title,
    summary: row.summary,
    link: row.link,
  };
}

function truncateText(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

export function normalizeInboxLink(link: string | null | undefined): string | null {
  if (link === undefined || link === null) return null;
  const trimmed = link.trim();
  if (!trimmed) return null;
  if (trimmed.length > INBOX_LINK_MAX) {
    throw new Error(`Inbox link exceeds ${INBOX_LINK_MAX} characters`);
  }
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    throw new Error('Inbox link must be a relative Hub path starting with /');
  }
  if (/[\0\r\n\\]/.test(trimmed)) {
    throw new Error('Inbox link contains invalid characters');
  }
  return trimmed;
}

function normalizeWriter(writer: string): string {
  const trimmed = writer.trim();
  if (!trimmed || trimmed.length > INBOX_WRITER_MAX) {
    throw new Error(`Inbox writer must be 1..${INBOX_WRITER_MAX} characters`);
  }
  return trimmed;
}

export function createInbox({
  db,
  now = Date.now,
  onInsert,
}: {
  db: Db;
  now?: () => number;
  onInsert?: (item: InboxItem) => void;
}) {
  function list(limit = INBOX_DEFAULT_LIMIT): InboxItem[] {
    const bounded = Math.max(1, Math.min(limit, INBOX_MAX_ROWS));
    return db
      .select()
      .from(agentResults)
      .orderBy(desc(agentResults.createdAt), desc(agentResults.id))
      .limit(bounded)
      .all()
      .map(toInboxItem);
  }

  function unreadCount(): number {
    const row = db
      .select({ count: sql<number>`count(*)` })
      .from(agentResults)
      .where(isNull(agentResults.readAt))
      .get();
    return row?.count ?? 0;
  }

  function state(): InboxState {
    return { unreadCount: unreadCount(), items: list(INBOX_DEFAULT_LIMIT) };
  }

  const live = createLiveHub<InboxState>(() => Promise.resolve(state()), null);

  function prune(): void {
    const cutoff = new Date(now() - INBOX_RETENTION_DAYS * 86_400_000);
    db.delete(agentResults).where(lt(agentResults.createdAt, cutoff)).run();
    db.run(
      sql`DELETE FROM agent_results WHERE id NOT IN (SELECT id FROM agent_results ORDER BY created_at DESC, id DESC LIMIT ${INBOX_MAX_ROWS})`,
    );
  }

  function write(input: InboxWriteInput): InboxItem | null {
    const writer = normalizeWriter(input.writer);
    const title = truncateText(input.title, INBOX_TITLE_MAX);
    const summary = truncateText(input.summary, INBOX_SUMMARY_MAX);
    if (!title) throw new Error('Inbox title is required');
    const link = normalizeInboxLink(input.link);
    const dedupeKey = input.dedupeKey?.trim() || null;
    const createdAt = input.createdAt ?? new Date(now());
    const readAt = input.readAt ?? null;

    const inserted = db
      .insert(agentResults)
      .values({
        writer,
        createdAt,
        readAt,
        title,
        summary,
        link,
        dedupeKey,
      })
      .onConflictDoNothing({ target: [agentResults.writer, agentResults.dedupeKey] })
      .returning()
      .get();

    if (!inserted) return null;
    prune();
    void live.notify();
    const kept = db.select().from(agentResults).where(eq(agentResults.id, inserted.id)).get();
    if (!kept) return null;
    const item = toInboxItem(kept);
    try {
      onInsert?.(item);
    } catch {
      // Push delivery never blocks or fails an inbox write.
    }
    return item;
  }

  function markRead(id: number): InboxItem | null {
    const updated = db
      .update(agentResults)
      .set({ readAt: new Date(now()) })
      .where(and(eq(agentResults.id, id), isNull(agentResults.readAt)))
      .returning()
      .get();
    if (updated) {
      void live.notify();
      return toInboxItem(updated);
    }
    const existing = db.select().from(agentResults).where(eq(agentResults.id, id)).get();
    return existing ? toInboxItem(existing) : null;
  }

  function clear(): void {
    db.delete(agentResults).run();
    void live.notify();
  }

  return {
    writer: { write } satisfies InboxWriter,
    write,
    list,
    state,
    unreadCount,
    markRead,
    prune,
    clear,
    subscribe: (signal?: AbortSignal) => live.subscribe(signal),
  };
}

export type Inbox = ReturnType<typeof createInbox>;

export function createInboxRouter(inbox: Inbox) {
  const inboxProcedure = ownerProcedure.use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN', message: 'An agent cannot access the inbox' });
    return next();
  });

  return router({
    list: inboxProcedure
      .meta({ pageOnly: true })
      .input(z.object({ limit: z.number().int().min(1).max(INBOX_MAX_ROWS).optional() }).optional())
      .query(({ input }) => inbox.list(input?.limit)),
    markRead: inboxProcedure
      .meta({
        label: 'Segna elemento inbox come letto',
        description: 'Mark one inbox item as read',
        pageOnly: true,
      })
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(({ input }) => {
        const item = inbox.markRead(input.id);
        if (!item) throw new TRPCError({ code: 'NOT_FOUND', message: 'Inbox item not found' });
        return item;
      }),
    onState: inboxProcedure.meta({ pageOnly: true }).subscription(({ signal }) => inbox.subscribe(signal)),
  });
}
