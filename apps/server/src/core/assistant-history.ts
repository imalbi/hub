import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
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
  if (
    scanContent('assistant-history', JSON.stringify(value)).length ||
    /(?:password|secret|token|api[ _-]?key)\s*[:=]\s*\S+/i.test(value)
  )
    return '[redacted]';
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

export function createAssistantHistory(db: Db, log: Pick<FastifyBaseLogger, 'warn'>, now = Date.now) {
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
          if (safe[key] !== undefined) safe[key] = safeText(safe[key]);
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

  function begin(source: Row['source'], request: string | null = null) {
    try {
      const row = db
        .insert(assistantTurns)
        .values({ source, request: safeText(request), startedAt: new Date(now()), status: 'running' })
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
    remove(id: number) {
      db.delete(assistantTurns).where(eq(assistantTurns.id, id)).run();
    },
    clear() {
      db.delete(assistantTurns).run();
    },
  };
}
