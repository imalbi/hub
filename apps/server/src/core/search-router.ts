import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { isClosedToAgents, isClosedToAssistant } from './agent-privacy.ts';
import { BAR_SEARCH_MAX_ROWS, filterSearchBarRows, type SearchBarRow } from './node-protocol.ts';
import type { SearchIndex } from './search.ts';
import { agentOrOwnerProcedure, hostLocalProcedure, ownerProcedure, router } from './trpc.ts';

export type RemoteSearch = {
  isConnected: () => boolean;
  search: (query: string, signal?: AbortSignal) => Promise<SearchBarRow[]>;
};

export type SearchBarResult = {
  online: boolean;
  rows: SearchBarRow[];
};

const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const searchInputSchema = z.object({
  query: z.string().trim().max(400),
  from: daySchema.optional(),
  to: daySchema.optional(),
  newest: z.boolean().default(false),
  limit: z.number().int().min(1).max(20).default(8),
});

export const searchBarInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(100),
});

const SEARCH_RECORDS_DESCRIPTION =
  'Search across Hub records (calendar events, notes, study materials and PDFs, job applications and kept mail headers) when a question spans modules or asks when, where, or what about something already saved in Hub. query is one to three key words, not the question: every word must be found, the last one also as a beginning. Set newest for "the last time". Zero rows means nothing with those words, so try fewer or other words before saying it is not there; incomplete true means Hub is still reading some records.';

export function createSearchRouter(index: SearchIndex, remoteSearch?: RemoteSearch) {
  const local = hostLocalProcedure.use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN' });
    return next();
  });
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
    bar: local
      .meta({
        label: 'Cerca dalla barra',
        description: 'Search Hub records from the desktop bar.',
        pageOnly: true,
      })
      .input(searchBarInputSchema)
      .query(async ({ input, signal }): Promise<SearchBarResult> => {
        if (remoteSearch) {
          if (!remoteSearch.isConnected()) return { online: false, rows: [] };
          try {
            const rows = await remoteSearch.search(input.query, signal);
            return { online: true, rows: filterSearchBarRows(rows) };
          } catch (error) {
            if (error instanceof Error && error.name === 'AbortError') return { online: true, rows: [] };
            return { online: false, rows: [] };
          }
        }
        const result = await index.search({ query: input.query, limit: BAR_SEARCH_MAX_ROWS, newest: false });
        return { online: true, rows: filterSearchBarRows(result.rows) };
      }),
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
