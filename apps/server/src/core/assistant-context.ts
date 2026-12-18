import { callTRPCProcedure, type AnyRouter } from '@trpc/server';
import { z } from 'zod';
import type { Db } from '../db/index.ts';
import { createCalendar, type Who } from '../modules/calendar/calendar.ts';
import { collectCalendarItems, collectNoteItems } from '../modules/calendar/brief.ts';
import { localDay } from './day.ts';
import type { Context } from './trpc.ts';

export const MAX_CONTEXT_SUMMARY_CHARS = 2400;

const studyTodaySchema = z.object({
  dayOff: z.boolean().optional(),
  blocks: z
    .array(
      z.object({
        subject: z.string().optional(),
        title: z.string(),
        minutes: z.number().optional(),
        done: z.boolean().optional(),
      }),
    )
    .default([]),
});

const mailTodosSchema = z.array(
  z.object({
    subject: z.string(),
    sender: z.string().nullable().optional(),
    ask: z.string(),
    deadline: z.number().nullable().optional(),
  }),
);

export function capLines(lines: readonly string[], maxChars: number): string {
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    const clean = line.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const cost = clean.length + (kept.length > 0 ? 1 : 0);
    if (length + cost > maxChars) {
      if (kept.length === 0 && maxChars > 1) {
        kept.push(`${clean.slice(0, maxChars - 1)}…`);
      }
      break;
    }
    kept.push(clean);
    length += cost;
  }
  return kept.join('\n');
}

function buildCoreContextLines(db: Db, now: Date): { today: string; lines: string[] } {
  const today = localDay(now);
  const endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7);
  const to = localDay(endDate);
  const todayPeople = createCalendar(db)
    .people()
    .filter((person) => person.showToday)
    .map((person) => person.name);
  const who: Who = todayPeople.length > 0 ? ['owner', ...todayPeople] : 'owner';
  const calendarItems = collectCalendarItems(db, today, to, who, 40);
  const noteItems = collectNoteItems(db, { limit: 20 });

  const lines: string[] = [`Calendario (${today} .. ${to}, giorni non elencati = nessun impegno):`];
  if (calendarItems.length === 0) {
    lines.push('- Nessun impegno nei prossimi 7 giorni.');
  } else {
    for (const item of calendarItems) {
      const time = item.start ? ` ${item.start}${item.end ? `-${item.end}` : ''}` : '';
      const owner = item.person ? ` (${item.person})` : '';
      lines.push(`- ${item.day}${time}: ${item.title}${owner}`);
    }
  }

  lines.push('Post-it aperti:');
  if (noteItems.length === 0) {
    lines.push('- Nessun post-it aperto.');
  } else {
    for (const note of noteItems) {
      lines.push(`- ${note.forDay}: ${note.text}`);
    }
  }

  return { today, lines };
}

/** Builds the core calendar and open post-its summary from a database handle (used by offline replay). */
export function buildCoreContextSummary(db: Db, now = new Date()): string {
  return capLines(buildCoreContextLines(db, now).lines, MAX_CONTEXT_SUMMARY_CHARS);
}

/** Builds a dated, bounded summary of current Hub data for the assistant system message. */
export async function buildAssistantContextSummary({
  db,
  router,
  ctx,
  availablePaths,
  now = new Date(),
  signal,
}: {
  db: Db;
  router: AnyRouter;
  ctx: Context;
  availablePaths: ReadonlySet<string>;
  now?: Date;
  signal?: AbortSignal;
}): Promise<string> {
  const { today, lines } = buildCoreContextLines(db, now);

  if (availablePaths.has('study.today')) {
    try {
      const raw = await callTRPCProcedure({
        router,
        path: 'study.today',
        type: 'query',
        ctx,
        getRawInput: async () => undefined,
        signal,
        batchIndex: 0,
      });
      const parsed = studyTodaySchema.safeParse(raw);
      if (parsed.success) {
        if (parsed.data.dayOff) {
          lines.push(`Studio oggi (${today}): giorno di pausa.`);
        } else if (parsed.data.blocks.length === 0) {
          lines.push(`Studio oggi (${today}): nessun blocco in programma.`);
        } else {
          lines.push(`Studio oggi (${today}):`);
          for (const block of parsed.data.blocks.slice(0, 10)) {
            const subject = block.subject ? `${block.subject}: ` : '';
            const minutes = block.minutes !== undefined ? ` (${block.minutes} min)` : '';
            const done = block.done ? ' [fatto]' : '';
            lines.push(`- ${subject}${block.title}${minutes}${done}`);
          }
        }
      }
    } catch {
      // Optional module read failed or unavailable: omit section instead of failing the turn.
    }
  }

  if (availablePaths.has('lavoro.mailCheck.todos')) {
    try {
      const raw = await callTRPCProcedure({
        router,
        path: 'lavoro.mailCheck.todos',
        type: 'query',
        ctx,
        getRawInput: async () => undefined,
        signal,
        batchIndex: 0,
      });
      const parsed = mailTodosSchema.safeParse(raw);
      if (parsed.success) {
        if (parsed.data.length === 0) {
          lines.push('Posta da rispondere: nessuna mail in attesa.');
        } else {
          lines.push('Posta da rispondere:');
          for (const todo of parsed.data.slice(0, 10)) {
            const sender = todo.sender ? `${todo.sender}: ` : '';
            lines.push(`- ${sender}${todo.ask} (${todo.subject})`);
          }
        }
      }
    } catch {
      // Optional module read failed or unavailable: omit section instead of failing the turn.
    }
  }

  return capLines(lines, MAX_CONTEXT_SUMMARY_CHARS);
}
