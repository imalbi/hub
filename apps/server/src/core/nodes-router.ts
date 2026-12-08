import { eq } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { peers } from '../db/schema.ts';
import type { NodeHub } from './node-hub.ts';
import { NODE_ID_PATTERN } from './node-protocol.ts';
import { ownerProcedure, protectedProcedure, router } from './trpc.ts';

export function createNodesRouter(nodeHub: NodeHub) {
  return router({
    state: protectedProcedure.query(() => nodeHub.state()),
    onState: protectedProcedure.subscription(({ signal }) => nodeHub.subscribe(signal)),
    revoke: ownerProcedure
      .meta({
        label: 'Revoca nodo',
        description: 'Revoke a paired secondary node and close its active connection',
        pageOnly: true,
        danger: true,
      })
      .input(z.object({ nodeId: z.string().regex(NODE_ID_PATTERN), confirmed: z.literal(true) }))
      .mutation(async ({ ctx, input }) => {
        const [removed] = await ctx.db
          .delete(peers)
          .where(eq(peers.nodeId, input.nodeId))
          .returning({ id: peers.id, nodeId: peers.nodeId });
        if (!removed) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such peer' });
        nodeHub.revoke(removed.nodeId);
        ctx.nodeSockets?.closeAll(removed.id);
        return { nodeId: removed.nodeId };
      }),
    dismissFallbackNotice: ownerProcedure
      .meta({
        label: 'Chiudi avviso fallback',
        description: 'Dismiss the post-fallback backup notice',
        pageOnly: true,
      })
      .mutation(async () => {
        await nodeHub.dismissFallbackNotice();
        return { dismissed: true };
      }),
  });
}
