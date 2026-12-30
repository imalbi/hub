import { EventEmitter, on } from 'node:events';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { protectedProcedure, router } from './trpc.ts';
import type { createConfirmations } from './confirmations.ts';

const notices = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    action: z.string(),
    input: z.unknown(),
    expiresAt: z.number(),
    label: z.string(),
    proposal: z.boolean(),
    turnId: z.number().nullable(),
    writer: z.string().nullable(),
  }),
);

export function createConfirmationsRouter(confirmations: ReturnType<typeof createConfirmations>) {
  const humanProcedure = protectedProcedure.use(({ ctx, next }) => {
    if (ctx.agentRequest || (ctx.client.kind !== 'loopback' && ctx.client.kind !== 'device'))
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Only a human client can confirm' });
    return next();
  });
  return router({
    status: protectedProcedure
      .meta({ label: 'Stato conferma', description: 'Read the status of a requested confirmation' })
      .input(z.object({ id: z.string().uuid() }))
      .query(({ ctx, input }) => {
        if (ctx.client.kind !== 'agent') throw new TRPCError({ code: 'FORBIDDEN' });
        return confirmations.status(input.id, ctx.client.agentId);
      }),
    onPending: humanProcedure.subscription(async function* ({ ctx, signal }) {
      const events = new EventEmitter();
      const changes = on(events, 'update', { signal });
      const unsubscribe = confirmations.subscribe((items) => events.emit('update', items), ctx.client);
      try {
        for await (const [items] of changes) yield notices.parse(items);
      } finally {
        unsubscribe();
      }
    }),
    confirm: humanProcedure
      .meta({ label: 'Conferma richiesta', description: 'Confirm a pending request on a human client' })
      .input(
        z.object({
          id: z.string().uuid(),
          confirmed: z.literal(true),
          // Only a proposal takes it: the owner's edit, validated by the action's own schema.
          input: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const result = await confirmations.confirm(input.id, ctx.client, input.input);
        // Whoever confirmed must read that it did not work: the page once said "Confermato" here.
        const failure = confirmations.failure(input.id);
        if (failure) throw failure;
        const id =
          typeof result === 'object' && result !== null && 'id' in result && typeof result.id === 'string'
            ? result.id
            : undefined;
        const response: { ok: true; id?: string } = { ok: true };
        if (id) response.id = id;
        return response;
      }),
    deny: humanProcedure
      .meta({ label: 'Rifiuta richiesta', description: 'Deny a pending request on a human client' })
      .input(z.object({ id: z.string().uuid() }))
      .mutation(({ ctx, input }) => {
        confirmations.deny(input.id, ctx.client);
        return { ok: true };
      }),
  });
}
