import { deviceTokenExpiresAt } from '../../core/auth.ts';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { devices } from '../../db/schema.ts';
import { deckUrl } from '../../core/origin.ts';
import { ownerProcedure, router } from '../../core/trpc.ts';

export const devicesRouter = router({
  // Only owners see the QR, so the LAN address stays off deck device connections.
  deckUrl: ownerProcedure.query(({ ctx }) => deckUrl(ctx.config)),

  list: ownerProcedure.query(async ({ ctx }) =>
    (await ctx.db.select().from(devices).orderBy(devices.id)).map(
      ({ id, name, scope, createdAt, lastSeenAt, lastSeenIp }) => ({
        id,
        name,
        scope,
        createdAt: createdAt.getTime(),
        lastSeenAt: lastSeenAt.getTime(),
        lastSeenIp,
        expiresAt: deviceTokenExpiresAt(createdAt, ctx.config.server.deviceTokenTtlDays),
      }),
    ),
  ),

  revoke: ownerProcedure
    .meta({
      label: 'Revoca dispositivo',
      description: 'Revoke a paired device: its token stops working and its open connections are closed',
      danger: true,
    })
    .input(z.object({ id: z.number().int(), confirmed: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      const removed = await ctx.db.delete(devices).where(eq(devices.id, input.id)).returning({ id: devices.id });
      if (removed.length === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such device' });
      ctx.sockets.closeAll(input.id);
    }),
});
