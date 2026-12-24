import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { isClosedToAgents, isClosedToAssistant } from './agent-privacy.ts';
import type { SearchIndex } from './search.ts';
import { agentOrOwnerProcedure, ownerProcedure, router } from './trpc.ts';

const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const searchInputSchema = z.object({
  query: z.string().trim().max(400),
  from: daySchema.optional(),
  to: daySchema.optional(),
  newest: z.boolean().default(false),
  limit: z.number().int().min(1).max(20).default(8),
});

const SEARCH_RECORDS_DESCRIPTION =
  'Search across Hub records (calendar events, notes, study materials and PDFs, job applications and kept mail headers) when a question spans modules or asks when, where, or what about something already saved in Hub. query is one to three key words, not the question: every word must be found, the last one also as a beginning. Set newest for "the last time". Zero rows means nothing with those words, so try fewer or other words before saying it is not there; incomplete true means Hub is still reading some records.';

export function createSearchRouter(index: SearchIndex) {
  return router({
    all: ownerProcedure
      .meta({
        label: 'Cerca ovunque',
        description: 'Search all enabled Hub modules for the owner.',
        pageOnly: true,
      })
      .use(({ ctx, next }) => {
        if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the PC can do this' });
        return next();
      })
      .input(searchInputSchema)
      .query(({ input }) => index.search(input)),
    records: agentOrOwnerProcedure
      .meta({
        label: 'Cerca in Hub',
        description: SEARCH_RECORDS_DESCRIPTION,
        assistantRead: true,
      })
      .input(searchInputSchema)
      .query(({ ctx, input }) => {
        const allowModule =
          ctx.client.kind === 'agent' || ctx.agentRequest
            ? (name: string) => !isClosedToAgents(ctx.config, name)
            : (name: string) => !isClosedToAssistant(ctx.config, name);
        return index.search(input, allowModule);
      }),
  });
}
