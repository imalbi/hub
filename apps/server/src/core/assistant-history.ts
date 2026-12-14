import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, isNotNull, isNull, lt, ne, notInArray, notLike, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { scanContent } from '../../../../scripts/private-scanner.ts';
import type { Db } from '../db/index.ts';
import { assistantTurns } from '../db/schema.ts';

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
const isDeskConversation = (id: string) => !id.startsWith(EXTERNAL_PREFIX) && !id.startsWith(LEGACY_PROBE_PREFIX);

export function createAssistantHistory(db: Db, log: Pick<FastifyBaseLogger, 'warn'>, now = Date.now) {
  let activeConversationId: string | null = null;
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
        for (const key of ['request', 'question', 'reply', 'outcome', 'followUp'] as const) {
          // The chat reads answers back from here, so an answer keeps the length the model gave it.
          if (safe[key] !== undefined)
            safe[key] = safeText(safe[key], key === 'outcome' ? 6000 : key === 'followUp' ? 60 : 1000);
        }
        if (safe.actions)
          safe.actions = safe.actions.slice(0, 3).map(({ path, status }) => ({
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
    recentContextTurns(conversationId: string, excludeId: number | null, limit = 6) {
      try {
        const conditions = [
          eq(assistantTurns.conversationId, conversationId),
          isNotNull(assistantTurns.request),
          isNotNull(assistantTurns.outcome),
          notInArray(assistantTurns.status, [...NON_CONTEXT_STATUSES]),
        ];
        if (excludeId !== null) conditions.push(ne(assistantTurns.id, excludeId));
        return db
          .select({ request: assistantTurns.request, outcome: assistantTurns.outcome })
          .from(assistantTurns)
          .where(and(...conditions))
          .orderBy(desc(assistantTurns.startedAt), desc(assistantTurns.id))
          .limit(limit)
          .all()
          .toReversed()
          .flatMap((row) =>
            row.request && row.outcome && row.request.trim().length > 0 && row.outcome.trim().length > 0
              ? [{ request: row.request, outcome: row.outcome }]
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
    },
  };
}
