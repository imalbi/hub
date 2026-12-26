import { TRPCError, type AnyRouter } from '@trpc/server';
import { and, desc, eq, isNull, lt, ne, not, notInArray, notLike, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/index.ts';
import { agentResults } from '../db/schema.ts';
import { isClosedToCaller } from './agent-privacy.ts';
import { createLiveHub } from './live.ts';
import { callActionAt } from './scheduler.ts';
import { agentOrOwnerProcedure, ownerProcedure, router } from './trpc.ts';

/** The Brief's item: calendar writes it, but its text gathers other modules too. */
export const BRIEF_INBOX = { writer: 'calendar', title: 'Brief del mattino' };
/** The rows Lavoro writes from the owner's mail (its `inbox-proposals.ts` and `recap.ts`), known by their keys. */
const MAIL_INBOX = { writer: 'lavoro', keys: ['proposal:%', 'mail-ask:%', 'recap:%'] };
export const INBOX_TITLE_MAX = 120;
export const INBOX_SUMMARY_MAX = 600;
export const INBOX_WRITER_MAX = 40;
export const INBOX_LINK_MAX = 512;
export const INBOX_SOURCE_MAX = 120;
export const INBOX_REPLY_LABEL_MAX = 60;
export const INBOX_REPLY_OUTCOME_MAX = 160;
export const INBOX_MAX_REPLIES = 3;
export const INBOX_MAX_ROWS = 500;
export const INBOX_RETENTION_DAYS = 30;
export const INBOX_DEFAULT_LIMIT = 100;
export const INBOX_READ_DEFAULT_LIMIT = 20;
export const INBOX_READ_MAX_LIMIT = 50;

export type InboxReply = {
  label: string;
  action?: string;
  input?: unknown;
  link?: string;
  primary?: boolean;
  outcome?: string;
  undoAction?: string;
  undoInput?: unknown;
};

export type InboxUndo = {
  action: string;
  input?: unknown;
};

export type InboxSpecialistInfo = {
  name: string;
  description: string;
  label: string;
  chat: boolean;
};

export type InboxItem = {
  id: number;
  writer: string;
  createdAt: string;
  readAt: string | null;
  title: string;
  summary: string;
  link: string | null;
  source: string | null;
  replies: InboxReply[] | null;
  outcome: string | null;
  undo: InboxUndo | null;
};

export type InboxReadItem = {
  writer: string;
  title: string;
  summary: string;
  createdAt: string;
  readAt: string | null;
};

export type InboxState = {
  unreadCount: number;
  unreadByWriter: Record<string, number>;
  items: InboxItem[];
  specialists: InboxSpecialistInfo[];
};

export type InboxWriteInput = {
  writer: string;
  title: string;
  summary: string;
  link?: string | null;
  dedupeKey?: string | null;
  createdAt?: Date;
  readAt?: Date | null;
  source?: string | null;
  replies?: InboxReply[] | null;
  outcome?: string | null;
  undo?: InboxUndo | null;
};

/** Narrow write capability passed to core producers without exposing database access. */
export type InboxWriter = {
  write: (input: InboxWriteInput) => InboxItem | null;
  resolveByDedupeKey: (writer: string, dedupeKey: string, outcome: string, undo?: InboxUndo | null) => InboxItem | null;
  reopenByDedupeKey: (writer: string, dedupeKey: string) => InboxItem | null;
};

export type ModuleInboxWriteInput = Omit<InboxWriteInput, 'writer'>;

/** Narrow write capability passed to modules with the writer name fixed to the module's own name. */
export type ModuleInboxWriter = {
  write: (input: ModuleInboxWriteInput) => InboxItem | null;
  resolveByDedupeKey: (dedupeKey: string, outcome: string, undo?: InboxUndo | null) => InboxItem | null;
  reopenByDedupeKey: (dedupeKey: string) => InboxItem | null;
};

/** Fixes `writer` after spreading so a module cannot write as another writer. */
export function scopeInboxWriter(writer: InboxWriter, name: string): ModuleInboxWriter {
  return {
    write: (input) => writer.write({ ...input, writer: name }),
    resolveByDedupeKey: (dedupeKey, outcome, undo) => writer.resolveByDedupeKey(name, dedupeKey, outcome, undo),
    reopenByDedupeKey: (dedupeKey) => writer.reopenByDedupeKey(name, dedupeKey),
  };
}

export function formatInboxTime(date: Date): string {
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function formatInboxOutcome(prefix: string, date: Date): string {
  return truncateText(`${prefix.trim()} alle ${formatInboxTime(date)}`, INBOX_REPLY_OUTCOME_MAX);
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
    source: row.source ?? null,
    replies: row.replies ?? null,
    outcome: row.outcome ?? null,
    undo: row.undo ?? null,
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

function normalizeReplyLink(link: string | undefined): string | undefined {
  if (link === undefined) return undefined;
  const trimmed = link.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > INBOX_LINK_MAX || /[\0\r\n\\]/.test(trimmed)) {
    throw new Error('Inbox reply link is invalid');
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) throw new Error('Inbox reply link is invalid');
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Inbox reply link must be a relative path or http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Inbox reply link must use http(s) or a relative path');
  }
  return trimmed;
}

const rawReplySchema = z.strictObject({
  label: z.string().trim().min(1).max(INBOX_REPLY_LABEL_MAX),
  action: z.string().trim().min(1).max(100).optional(),
  input: z.unknown().optional(),
  link: z.string().trim().min(1).max(INBOX_LINK_MAX).optional(),
  primary: z.boolean().optional(),
  outcome: z.string().trim().min(1).max(INBOX_REPLY_OUTCOME_MAX).optional(),
  undoAction: z.string().trim().min(1).max(100).optional(),
  undoInput: z.unknown().optional(),
});

function validateModuleActionPath(action: string, writer: string, field: string): string {
  if (!action.startsWith(`${writer}.`) || /\s/.test(action)) {
    throw new Error(`Inbox reply ${field} must belong to writer "${writer}"`);
  }
  return action;
}

function normalizeInboxReplies(replies: InboxReply[] | null | undefined, writer: string): InboxReply[] | null {
  if (!replies || replies.length === 0) return null;
  if (replies.length > INBOX_MAX_REPLIES) {
    throw new Error(`Inbox item accepts at most ${INBOX_MAX_REPLIES} replies`);
  }
  return replies.map((raw) => {
    const parsed = rawReplySchema.parse(raw);
    const link = normalizeReplyLink(parsed.link);
    const action = parsed.action ? validateModuleActionPath(parsed.action, writer, 'action') : undefined;
    const undoAction = parsed.undoAction
      ? validateModuleActionPath(parsed.undoAction, writer, 'undoAction')
      : undefined;
    if (!action && !link) {
      throw new Error('Inbox reply must define either action or link');
    }
    return {
      label: parsed.label,
      ...(action !== undefined ? { action } : {}),
      ...(parsed.input !== undefined ? { input: parsed.input } : {}),
      ...(link !== undefined ? { link } : {}),
      ...(parsed.primary ? { primary: true } : {}),
      ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
      ...(undoAction !== undefined ? { undoAction } : {}),
      ...(parsed.undoInput !== undefined ? { undoInput: parsed.undoInput } : {}),
    };
  });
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
  let specialists: InboxSpecialistInfo[] = [];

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

  /** `hidden` leaves rows out inside the query, so the limit still returns the newest of the others. */
  function read(
    input?: { writer?: string; limit?: number },
    hidden?: { writer: (writer: string) => boolean; brief: boolean; mail: boolean },
  ): InboxReadItem[] {
    const bounded = Math.max(1, Math.min(input?.limit ?? INBOX_READ_DEFAULT_LIMIT, INBOX_READ_MAX_LIMIT));
    const writer = input?.writer?.trim() ? normalizeWriter(input.writer) : null;
    return db
      .select({
        writer: agentResults.writer,
        title: agentResults.title,
        summary: agentResults.summary,
        createdAt: agentResults.createdAt,
        readAt: agentResults.readAt,
      })
      .from(agentResults)
      .where(
        and(
          writer ? eq(agentResults.writer, writer) : undefined,
          hidden
            ? notInArray(
                agentResults.writer,
                db
                  .selectDistinct({ writer: agentResults.writer })
                  .from(agentResults)
                  .all()
                  .map((row) => row.writer)
                  .filter(hidden.writer),
              )
            : undefined,
          hidden?.brief
            ? not(
                sql`(${agentResults.writer} = ${BRIEF_INBOX.writer} AND ${agentResults.title} = ${BRIEF_INBOX.title})`,
              )
            : undefined,
          hidden?.mail
            ? or(
                ne(agentResults.writer, MAIL_INBOX.writer),
                isNull(agentResults.dedupeKey),
                and(...MAIL_INBOX.keys.map((key) => notLike(agentResults.dedupeKey, key))),
              )
            : undefined,
        ),
      )
      .orderBy(desc(agentResults.createdAt), desc(agentResults.id))
      .limit(bounded)
      .all()
      .map((row) => ({
        writer: row.writer,
        title: row.title,
        summary: row.summary,
        createdAt: row.createdAt.toISOString(),
        readAt: row.readAt ? row.readAt.toISOString() : null,
      }));
  }

  function getById(id: number): InboxItem | null {
    const row = db.select().from(agentResults).where(eq(agentResults.id, id)).get();
    return row ? toInboxItem(row) : null;
  }

  function unreadCount(): number {
    const row = db
      .select({ count: sql<number>`count(*)` })
      .from(agentResults)
      .where(isNull(agentResults.readAt))
      .get();
    return row?.count ?? 0;
  }

  function unreadByWriter(): Record<string, number> {
    const rows = db
      .select({ writer: agentResults.writer, count: sql<number>`count(*)` })
      .from(agentResults)
      .where(isNull(agentResults.readAt))
      .groupBy(agentResults.writer)
      .all();
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.writer] = row.count;
    return counts;
  }

  function state(): InboxState {
    return {
      unreadCount: unreadCount(),
      unreadByWriter: unreadByWriter(),
      items: list(INBOX_DEFAULT_LIMIT),
      specialists,
    };
  }

  const live = createLiveHub<InboxState>(() => Promise.resolve(state()), null);

  function setSpecialists(next: { name: string; description: string; label?: string; chat?: boolean }[]): void {
    specialists = next.map((item) => ({
      name: item.name,
      description: item.description,
      label: item.label ?? item.name,
      chat: item.chat ?? true,
    }));
    void live.notify();
  }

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
    const source = input.source?.trim() ? truncateText(input.source, INBOX_SOURCE_MAX) : null;
    const replies = normalizeInboxReplies(input.replies, writer);
    const outcome = input.outcome?.trim() ? truncateText(input.outcome, INBOX_REPLY_OUTCOME_MAX) : null;
    const undo =
      input.undo && validateModuleActionPath(input.undo.action, writer, 'undo.action')
        ? { action: input.undo.action, ...(input.undo.input !== undefined ? { input: input.undo.input } : {}) }
        : null;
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
        source,
        replies,
        outcome,
        undo,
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

  function markWriterRead(writer: string): number {
    const normalized = normalizeWriter(writer);
    const res = db
      .update(agentResults)
      .set({ readAt: new Date(now()) })
      .where(and(eq(agentResults.writer, normalized), isNull(agentResults.readAt)))
      .run();
    const changed = Number(res.changes);
    if (changed > 0) void live.notify();
    return changed;
  }

  function resolveById(id: number, outcome: string, undo?: InboxUndo | null): InboxItem | null {
    const existing = db.select().from(agentResults).where(eq(agentResults.id, id)).get();
    if (!existing) return null;
    const normalizedOutcome = truncateText(outcome, INBOX_REPLY_OUTCOME_MAX);
    const normalizedUndo =
      undo && validateModuleActionPath(undo.action, existing.writer, 'undo.action')
        ? { action: undo.action, ...(undo.input !== undefined ? { input: undo.input } : {}) }
        : null;
    const updated = db
      .update(agentResults)
      .set({
        outcome: normalizedOutcome,
        undo: normalizedUndo,
        readAt: existing.readAt ?? new Date(now()),
      })
      .where(eq(agentResults.id, id))
      .returning()
      .get();
    if (!updated) return null;
    void live.notify();
    return toInboxItem(updated);
  }

  function resolveByDedupeKey(
    writer: string,
    dedupeKey: string,
    outcome: string,
    undo?: InboxUndo | null,
  ): InboxItem | null {
    const normalizedWriter = normalizeWriter(writer);
    const normalizedKey = dedupeKey.trim();
    if (!normalizedKey) return null;
    const existing = db
      .select()
      .from(agentResults)
      .where(and(eq(agentResults.writer, normalizedWriter), eq(agentResults.dedupeKey, normalizedKey)))
      .get();
    if (!existing) return null;
    return resolveById(existing.id, outcome, undo);
  }

  /** Dedupe keys of the writer's items that have no outcome yet. */
  function openKeys(writer: string): string[] {
    return db
      .select({ dedupeKey: agentResults.dedupeKey })
      .from(agentResults)
      .where(and(eq(agentResults.writer, normalizeWriter(writer)), isNull(agentResults.outcome)))
      .all()
      .flatMap((row) => (row.dedupeKey === null ? [] : [row.dedupeKey]));
  }

  function reopenById(id: number): InboxItem | null {
    const updated = db
      .update(agentResults)
      .set({ outcome: null, undo: null })
      .where(eq(agentResults.id, id))
      .returning()
      .get();
    if (!updated) return null;
    void live.notify();
    return toInboxItem(updated);
  }

  function reopenByDedupeKey(writer: string, dedupeKey: string): InboxItem | null {
    const normalizedWriter = normalizeWriter(writer);
    const normalizedKey = dedupeKey.trim();
    if (!normalizedKey) return null;
    const updated = db
      .update(agentResults)
      .set({ outcome: null, undo: null })
      .where(and(eq(agentResults.writer, normalizedWriter), eq(agentResults.dedupeKey, normalizedKey)))
      .returning()
      .get();
    if (!updated) return null;
    void live.notify();
    return toInboxItem(updated);
  }

  function clear(): void {
    db.delete(agentResults).run();
    void live.notify();
  }

  return {
    writer: { write, resolveByDedupeKey, reopenByDedupeKey } satisfies InboxWriter,
    write,
    list,
    read,
    getById,
    state,
    unreadCount,
    markRead,
    markWriterRead,
    resolveById,
    resolveByDedupeKey,
    openKeys,
    reopenById,
    reopenByDedupeKey,
    setSpecialists,
    now,
    prune,
    clear,
    subscribe: (signal?: AbortSignal) => live.subscribe(signal),
  };
}

export type Inbox = ReturnType<typeof createInbox>;

export function createInboxRouter(inbox: Inbox, getRouter?: () => AnyRouter | undefined) {
  const inboxProcedure = ownerProcedure.use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN', message: 'An agent cannot access the inbox' });
    return next();
  });

  return router({
    read: agentOrOwnerProcedure
      .meta({
        label: 'Leggi inbox',
        description:
          'Read recent inbox items (writer, title, summary, createdAt, readAt), newest first, optionally filtered by writer (default 20, max 50). Never returns actions, links or payloads, and never marks anything as read.',
      })
      .input(
        z
          .object({
            writer: z.string().trim().min(1).max(INBOX_WRITER_MAX).optional(),
            limit: z.number().int().min(1).max(INBOX_READ_MAX_LIMIT).optional(),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) => {
        if (ctx.client.kind !== 'agent' && !ctx.agentRequest) return inbox.read(input);
        const appRouter = getRouter?.();
        // The Brief's own read decides who may see its text; unknown counts as no.
        const brief = appRouter
          ? await callActionAt(appRouter, ctx, 'calendar.brief.latest').then(
              () => false,
              () => true,
            )
          : true;
        return inbox.read(input, {
          writer: (writer) => isClosedToCaller(ctx, writer),
          brief,
          mail: isClosedToCaller(ctx, 'lavoro.mailCheck'),
        });
      }),
    list: inboxProcedure
      .meta({ pageOnly: true })
      .input(z.object({ limit: z.number().int().min(1).max(INBOX_MAX_ROWS).optional() }).optional())
      .query(({ input }) => inbox.list(input?.limit)),
    state: inboxProcedure.meta({ pageOnly: true }).query(() => inbox.state()),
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
    markWriterRead: inboxProcedure
      .meta({
        label: 'Segna thread inbox come letto',
        description: 'Mark every unread inbox item for a writer as read',
        pageOnly: true,
      })
      .input(z.object({ writer: z.string().trim().min(1).max(INBOX_WRITER_MAX) }))
      .mutation(({ input }) => ({ count: inbox.markWriterRead(input.writer) })),
    reply: inboxProcedure
      .meta({
        label: 'Rispondi a proposta inbox',
        description: 'Run the action attached to an inbox reply button and record its outcome',
        pageOnly: true,
      })
      .input(
        z.object({
          id: z.number().int().positive(),
          replyIndex: z
            .number()
            .int()
            .min(0)
            .max(INBOX_MAX_REPLIES - 1),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const item = inbox.getById(input.id);
        if (!item) throw new TRPCError({ code: 'NOT_FOUND', message: 'Inbox item not found' });
        const reply = item.replies?.[input.replyIndex];
        if (!reply?.action) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Reply does not invoke an action' });
        }
        validateModuleActionPath(reply.action, item.writer, 'action');
        const appRouter = getRouter?.();
        if (!appRouter) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Router unavailable for inbox reply' });
        }
        await callActionAt(appRouter, ctx, reply.action, reply.input);
        const latest = inbox.getById(item.id);
        if (!latest) throw new TRPCError({ code: 'NOT_FOUND', message: 'Inbox item not found' });
        if (latest.outcome !== null) return latest;
        const undo = reply.undoAction
          ? {
              action: reply.undoAction,
              ...(reply.undoInput !== undefined ? { input: reply.undoInput } : {}),
            }
          : null;
        return (
          inbox.resolveById(item.id, formatInboxOutcome(reply.outcome ?? reply.label, new Date(inbox.now())), undo) ??
          latest
        );
      }),
    undo: inboxProcedure
      .meta({
        label: 'Annulla azione inbox',
        description: 'Run the inverse action recorded on a resolved inbox item',
        pageOnly: true,
      })
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const item = inbox.getById(input.id);
        if (!item) throw new TRPCError({ code: 'NOT_FOUND', message: 'Inbox item not found' });
        if (!item.undo) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Inbox item cannot be undone' });
        }
        validateModuleActionPath(item.undo.action, item.writer, 'undo.action');
        const appRouter = getRouter?.();
        if (!appRouter) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Router unavailable for inbox undo' });
        }
        await callActionAt(appRouter, ctx, item.undo.action, item.undo.input);
        return inbox.reopenById(item.id) ?? item;
      }),
    onState: inboxProcedure.meta({ pageOnly: true }).subscription(({ signal }) => inbox.subscribe(signal)),
  });
}
