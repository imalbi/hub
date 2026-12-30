import type { CapabilityRegistry } from './capabilities.ts';
import type { ExtractionAdapter } from './extraction.ts';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { mailWindowStart } from './extraction-adapter.ts';
import { extractionSelectionSchema, type createExtraction } from './extraction.ts';
import { loopbackProcedure, router } from './trpc.ts';

export function createExtractionRouter(
  service: ReturnType<typeof createExtraction>,
  capabilities: CapabilityRegistry,
  adapter: ExtractionAdapter,
) {
  const owner = loopbackProcedure.meta({ pageOnly: true }).use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN' });
    if (!ctx.config.assistant.enabled) throw new TRPCError({ code: 'PRECONDITION_FAILED' });
    return next();
  });
  const id = z.string().length(64);
  return router({
    source: owner.input(extractionSelectionSchema).query(({ input }) => adapter.read(input)),
    sources: owner
      .meta({ label: 'Cerca sorgente', description: 'Search explicitly selected extraction sources' })
      .input(z.object({ kind: z.enum(['mail', 'note']), query: z.string().min(2).max(100) }))
      .mutation(async ({ input }) => {
        const query = input.query.toLocaleLowerCase();
        if (input.kind === 'note')
          return (capabilities.get('extractionNotes')?.list() ?? [])
            .filter((note) => note.text.toLocaleLowerCase().includes(query))
            .slice(0, 20)
            .map((note) => ({ kind: input.kind, source: 'notes', id: note.id, title: note.text }));
        const mail = capabilities.get('mail');
        if (!mail) return [];
        const lists = await Promise.all(
          mail.accounts().map(async ({ account }) => {
            const listed = await mail.listThreadEntries(account, mailWindowStart());
            if (listed.truncated)
              throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Incomplete mail window' });
            return listed.entries
              .filter((entry) => entry.mailbox === 'inbox' && entry.subject.toLocaleLowerCase().includes(query))
              .map((entry) => ({
                kind: input.kind,
                source: 'mail-messages',
                id: `${account}:${entry.id}`,
                title: entry.subject,
              }));
          }),
        );
        return lists.flat().slice(0, 20);
      }),
    preview: owner
      .meta({ label: 'Anteprima estrazione', description: 'Preview proposals for an explicitly selected source' })
      .input(extractionSelectionSchema)
      .mutation(({ ctx, input }) => service.preview(ctx, input)),
    pending: owner.query(({ ctx }) => service.pending(ctx)),
    reviews: owner
      .input(z.object({ ids: z.array(id).max(3) }))
      .query(({ ctx, input }) => service.reviews(ctx, input.ids)),
    edit: owner
      .meta({ label: 'Modifica proposta', description: 'Create an immutable edited review version' })
      .input(z.object({ id, input: z.record(z.string(), z.unknown()) }))
      .mutation(({ ctx, input }) => service.edit(ctx, input.id, input.input)),
    reject: owner
      .meta({ label: 'Rifiuta proposta', description: 'Reject a ready extraction proposal' })
      .input(z.object({ id }))
      .mutation(({ ctx, input }) => service.reject(ctx, input.id)),
    request: owner
      .meta({ label: 'Conferma proposta', description: 'Request individual PC confirmation of a review' })
      .input(z.object({ id }))
      .mutation(({ ctx, input }) => service.request(ctx, input.id)),
  });
}
