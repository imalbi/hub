import { callTRPCProcedure, type AnyRouter } from '@trpc/server';
import { z } from 'zod';
import { maskSecrets } from './assistant-secrets.ts';
import type { Context } from './trpc.ts';

// Room for the ids too: about 45 characters on each line.
export const MAX_CONTEXT_SUMMARY_CHARS = 4000;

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
  // Mask joined text before capping so multi-line private keys and edge secrets never leak partially.
  const maskedLines = maskSecrets(lines.join('\n')).split('\n');
  const kept: string[] = [];
  let length = 0;
  for (const line of maskedLines) {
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

/** Builds a dated, bounded summary of current Hub data for the assistant system message. */
export async function buildAssistantContextSummary({
  router,
  ctx,
  availablePaths,
  coreContext,
  signal,
}: {
  router: AnyRouter;
  ctx: Context;
  availablePaths: ReadonlySet<string>;
  coreContext: () => { today: string; lines: string[] };
  signal?: AbortSignal;
}): Promise<string> {
  const { today, lines } = coreContext();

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
