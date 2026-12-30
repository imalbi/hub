import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gte, isNotNull, isNull, like, lt, ne, notInArray, notLike, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { scanContent } from '../../../../scripts/private-scanner.ts';
import type { Db } from '../db/index.ts';
import { assistantTurns } from '../db/schema.ts';

/** The most one turn may do: eight proposals side by side. */
export const MAX_TURN_ACTIONS = 8;
/** How many past turns the assistant conversation shows, oldest dropped past this. */
export const MAX_CONTEXT_TURNS = 30;

type Row = typeof assistantTurns.$inferSelect;
type Patch = Partial<
  Pick<
    Row,
    | 'request'
    | 'question'
    | 'reply'
    | 'status'
    | 'outcome'
    | 'followUp'
    | 'sources'
    | 'actions'
    | 'unknownTools'
    | 'captureMs'
    | 'transcriptionMs'
    | 'planningMs'
    | 'executionMs'
  >
>;
type Stage = 'captureMs' | 'transcriptionMs' | 'planningMs' | 'executionMs';
export type AssistantTurn = {
  id: number | null;
  update: (patch: Patch) => void;
  time: (stage: Stage) => () => void;
  finish: () => void;
};

function safeText(value: string | null, limit = 1000) {
  if (value === null) return null;
  // JSON quoting prevents request text from impersonating the guard's allow-comment syntax.
  if (/(?:password|secret|token|api[ _-]?key)\s*[:=]\s*\S+/i.test(value)) return '[redacted]';
  const masked = maskFindings(JSON.stringify(value));
  if (masked === null) return '[redacted]';
  return masked.length > limit ? `${masked.slice(0, limit - 1)}…` : masked;
}

/** Replaces each private span (an address, a path) so the rest of a reply, such as a found mail, still reads. */
function maskFindings(json: string) {
  const findings = scanContent('assistant-history', json);
  const spans: Array<[number, number]> = [];
  for (const { index, length } of findings) {
    if (index === undefined || length === undefined) return null;
    spans.push([index, index + length]);
  }
  let out = json;
  let cut = Infinity;
  for (const [start, end] of spans.toSorted((a, b) => b[0] - a[0])) {
    out = `${out.slice(0, start)}[redacted]${out.slice(Math.min(end, cut))}`;
    cut = start;
  }
  try {
    const parsed: unknown = JSON.parse(out);
    return typeof parsed === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

const NON_CONTEXT_STATUSES = [
  'running',
  'cancelled',
  'interrupted',
  'model_unavailable',
  'audio_failed',
  'recognition_failed',
] as const;

// A conversation id a script brought itself (host token) is stored with this prefix, so it can never be restored as
// the desk's active conversation. `probe-` is the legacy id of the 195 probe script, written before the prefix existed.
// shortcut: a legacy `probe-` match by prefix, drop once no such row is left in the 30-day history.
const EXTERNAL_PREFIX = 'ext:';
const LEGACY_PROBE_PREFIX = 'probe-';
export const THREAD_PREFIX = 'thread:';
const isDeskConversation = (id: string) =>
  !id.startsWith(EXTERNAL_PREFIX) && !id.startsWith(LEGACY_PROBE_PREFIX) && !id.startsWith(THREAD_PREFIX);

export function threadConversationId(writer: string, index: number): string {
  return `${THREAD_PREFIX}${writer}:${index}`;
}

export function createAssistantHistory(db: Db, log: Pick<FastifyBaseLogger, 'warn'>, now = Date.now) {
  let activeConversationId: string | null = null;
  const activeThreads = new Map<string, { index: number; dividerAt: string | null }>();

  function highestThreadIndex(writer: string): number {
    const prefix = `${THREAD_PREFIX}${writer}:`;
    const rows = db
      .select({ conversationId: assistantTurns.conversationId })
      .from(assistantTurns)
      .where(like(assistantTurns.conversationId, `${prefix}%`))
      .all();
    let maxIdx = 0;
    for (const row of rows) {
      if (!row.conversationId?.startsWith(prefix)) continue;
      const num = Number(row.conversationId.slice(prefix.length));
      if (Number.isInteger(num) && num > maxIdx) maxIdx = num;
    }
    return maxIdx;
  }

  function currentThreadConversationId(writer: string): string {
    const cached = activeThreads.get(writer);
    if (cached) return threadConversationId(writer, cached.index);
    const highest = highestThreadIndex(writer);
    return threadConversationId(writer, highest > 0 ? highest : 1);
  }

  function newThreadConversation(writer: string) {
    const cached = activeThreads.get(writer);
    const highest = highestThreadIndex(writer);
    const currentIndex = cached?.index ?? (highest > 0 ? highest : 1);
    const currentId = threadConversationId(writer, currentIndex);
    const currentCount =
      db
        .select({ count: sql<number>`count(*)` })
        .from(assistantTurns)
        .where(eq(assistantTurns.conversationId, currentId))
        .get()?.count ?? 0;
    const nextIndex = currentCount > 0 ? Math.max(highest, currentIndex) + 1 : currentIndex;
    const dividerAt = new Date(now()).toISOString();
    activeThreads.set(writer, { index: nextIndex, dividerAt });
    return {
      writer,
      index: nextIndex,
      conversationId: threadConversationId(writer, nextIndex),
      dividerAt,
    };
  }

  function readThreadHistory(writer: string) {
    prune();
    const prefix = `${THREAD_PREFIX}${writer}:`;
    const allRows = db
      .select()
      .from(assistantTurns)
      .where(like(assistantTurns.conversationId, `${prefix}%`))
      .orderBy(asc(assistantTurns.startedAt), asc(assistantTurns.id))
      .all();

    const grouped = new Map<number, typeof allRows>();
    let highest = 0;
    for (const row of allRows) {
      if (!row.conversationId?.startsWith(prefix)) continue;
      const index = Number(row.conversationId.slice(prefix.length));
      if (!Number.isInteger(index) || index <= 0) continue;
      if (index > highest) highest = index;
      const bucket = grouped.get(index);
      if (bucket) bucket.push(row);
      else grouped.set(index, [row]);
    }

    const cached = activeThreads.get(writer);
    const currentIndex = cached?.index ?? (highest > 0 ? highest : 1);
    const dividerAt =
      cached?.dividerAt ?? (highest > 1 ? (grouped.get(currentIndex)?.[0]?.startedAt.toISOString() ?? null) : null);

    const mapTurns = (rows: typeof allRows) =>
      rows.map((row) => ({
        ...row,
        startedAt: row.startedAt.toISOString(),
        endedAt: row.endedAt?.toISOString() ?? null,
      }));

    const previousGroups = [...grouped.entries()]
      .filter(([index, rows]) => index < currentIndex && rows.length > 0)
      .toSorted(([a], [b]) => a - b)
      .map(([index, rows]) => ({
        index,
        conversationId: threadConversationId(writer, index),
        turns: mapTurns(rows),
      }));

    return {
      writer,
      currentIndex,
      conversationId: threadConversationId(writer, currentIndex),
      dividerAt,
      currentTurns: mapTurns(grouped.get(currentIndex) ?? []),
      previousGroups,
    };
  }
  function warn() {
    log.warn({ event: 'assistant.history.failed' }, 'Assistant history could not be saved or read');
  }
  function prune() {
    db.delete(assistantTurns)
      .where(lt(assistantTurns.startedAt, new Date(now() - 30 * 86400000)))
      .run();
    db.run(sql`DELETE FROM assistant_turns WHERE id NOT IN (
      SELECT id FROM assistant_turns ORDER BY started_at DESC, id DESC LIMIT 500
    )`);
  }
  try {
    db.update(assistantTurns)
      .set({ status: 'interrupted', endedAt: new Date(now()) })
      .where(isNull(assistantTurns.endedAt))
      .run();
    prune();
  } catch {
    warn();
  }

  function handle(id: number | null, initial?: Row): AssistantTurn {
    const durations = {
      captureMs: initial?.captureMs ?? null,
      transcriptionMs: initial?.transcriptionMs ?? null,
      planningMs: initial?.planningMs ?? null,
      executionMs: initial?.executionMs ?? null,
    };
    function write(patch: Partial<typeof assistantTurns.$inferInsert>) {
      if (id === null) return;
      try {
        db.update(assistantTurns).set(patch).where(eq(assistantTurns.id, id)).run();
        prune();
      } catch {
        warn();
      }
    }
    return {
      id,
      update(patch) {
        const safe = { ...patch };
        for (const key of ['request', 'question', 'reply', 'outcome'] as const) {
          // The chat reads answers back from here, so an answer keeps the length the model gave it.
          if (safe[key] !== undefined) safe[key] = safeText(safe[key], key === 'outcome' ? 6000 : 1000);
        }
        // One ready reply per line, each masked and bounded on its own.
        if (safe.followUp)
          safe.followUp = safe.followUp
            .split('\n')
            .map((line) => safeText(line, 60))
            .join('\n');
        if (safe.sources)
          safe.sources = safe.sources
            .filter(({ href }) => /^(?:\/desk|https?:\/\/)/.test(href) && href.length <= 500)
            .slice(0, 3)
            .map((source) => ({ ...source, title: safeText(source.title, 200) ?? '[redacted]' }));
        if (safe.actions)
          safe.actions = safe.actions.slice(0, MAX_TURN_ACTIONS).map(({ path, status }) => ({
            path: safeText(path, 100) ?? '[redacted]',
            status,
          }));
        if (safe.unknownTools)
          safe.unknownTools = safe.unknownTools.slice(0, 3).map((name) => safeText(name, 100) ?? '[redacted]');
        write(safe);
      },
      time(stage) {
        const start = now();
        let stopped = false;
        return () => {
          if (stopped) return;
          stopped = true;
          durations[stage] = (durations[stage] ?? 0) + Math.max(0, now() - start);
          write({ [stage]: durations[stage] });
        };
      },
      finish: () => write({ endedAt: new Date(now()) }),
    };
  }

  function currentConversationId() {
    if (activeConversationId !== null) return activeConversationId;
    try {
      const latest = db
        .select({ conversationId: assistantTurns.conversationId })
        .from(assistantTurns)
        .where(
          and(
            isNotNull(assistantTurns.conversationId),
            notLike(assistantTurns.conversationId, `${EXTERNAL_PREFIX}%`),
            notLike(assistantTurns.conversationId, `${LEGACY_PROBE_PREFIX}%`),
            notLike(assistantTurns.conversationId, `${THREAD_PREFIX}%`),
          ),
        )
        .orderBy(desc(assistantTurns.startedAt), desc(assistantTurns.id))
        .limit(1)
        .get();
      activeConversationId = latest?.conversationId ?? randomUUID();
      return activeConversationId;
    } catch {
      warn();
      throw new Error('History unavailable');
    }
  }

  /** The id a turn is stored under: a caller that is not the desk or deck chat gets its own, never an active one. */
  function conversationKey(id: string, external: boolean) {
    return external ? `${EXTERNAL_PREFIX}${id}` : id;
  }

  function newConversation() {
    activeConversationId = randomUUID();
    return { conversationId: activeConversationId };
  }

  function begin(source: Row['source'], request: string | null = null, conversationId: string | null = null) {
    try {
      const row = db
        .insert(assistantTurns)
        .values({
          conversationId,
          source,
          request: safeText(request),
          startedAt: new Date(now()),
          status: 'running',
        })
        .returning()
        .get();
      prune();
      return handle(row.id);
    } catch {
      warn();
      return handle(null);
    }
  }
  return {
    begin,
    currentConversationId,
    conversationKey,
    newConversation,
    currentThreadConversationId,
    newThreadConversation,
    readThreadHistory,
    resume(id: number | null, request: string, question: string, reply: string) {
      try {
        const row =
          id === null
            ? undefined
            : db
                .select()
                .from(assistantTurns)
                .where(and(eq(assistantTurns.id, id), eq(assistantTurns.status, 'clarification')))
                .get();
        if (!row || row.request !== safeText(request) || row.question !== safeText(question)) return handle(null);
        if (row.conversationId !== null && isDeskConversation(row.conversationId))
          activeConversationId = row.conversationId;
        const turn = handle(row.id, row);
        db.update(assistantTurns).set({ endedAt: null }).where(eq(assistantTurns.id, row.id)).run();
        turn.update({ reply, status: 'running' });
        return turn;
      } catch {
        warn();
        return handle(null);
      }
    },
    list() {
      try {
        prune();
        return db
          .select()
          .from(assistantTurns)
          .orderBy(desc(assistantTurns.startedAt), desc(assistantTurns.id))
          .all()
          .map((row) => ({
            ...row,
            startedAt: row.startedAt.toISOString(),
            endedAt: row.endedAt?.toISOString() ?? null,
          }));
      } catch {
        warn();
        throw new Error('History unavailable');
      }
    },
    conversationTurns(conversationId: string) {
      try {
        prune();
        return db
          .select()
          .from(assistantTurns)
          .where(eq(assistantTurns.conversationId, conversationId))
          .orderBy(asc(assistantTurns.startedAt), asc(assistantTurns.id))
          .all()
          .map((row) => ({
            ...row,
            startedAt: row.startedAt.toISOString(),
            endedAt: row.endedAt?.toISOString() ?? null,
          }));
      } catch {
        warn();
        throw new Error('History unavailable');
      }
    },
    recentContextTurns(conversationId: string, excludeId: number | null, limit = MAX_CONTEXT_TURNS, since = 0) {
      try {
        const conditions = [
          eq(assistantTurns.conversationId, conversationId),
          isNotNull(assistantTurns.request),
          isNotNull(assistantTurns.outcome),
          notInArray(assistantTurns.status, [...NON_CONTEXT_STATUSES]),
          gte(assistantTurns.startedAt, new Date(since)),
        ];
        if (excludeId !== null) conditions.push(ne(assistantTurns.id, excludeId));
        return db
          .select({
            id: assistantTurns.id,
            startedAt: assistantTurns.startedAt,
            request: assistantTurns.request,
            outcome: assistantTurns.outcome,
          })
          .from(assistantTurns)
          .where(and(...conditions))
          .orderBy(desc(assistantTurns.startedAt), desc(assistantTurns.id))
          .limit(limit)
          .all()
          .toReversed()
          .flatMap((row) =>
            row.request && row.outcome && row.request.trim().length > 0 && row.outcome.trim().length > 0
              ? [{ id: row.id, startedAt: row.startedAt, request: row.request, outcome: row.outcome }]
              : [],
          );
      } catch {
        warn();
        return [];
      }
    },
    remove(id: number) {
      db.delete(assistantTurns).where(eq(assistantTurns.id, id)).run();
    },
    clear() {
      db.delete(assistantTurns).run();
      activeConversationId = randomUUID();
      activeThreads.clear();
    },
  };
}
