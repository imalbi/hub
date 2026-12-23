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
      ({ id, name, scope, createdAt, lastSeenAt, lastSeenIp, pcAccess }) => ({
        id,
        name,
        scope,
        pcAccess,
        createdAt: createdAt.getTime(),
        lastSeenAt: lastSeenAt.getTime(),
        lastSeenIp,
        expiresAt: deviceTokenExpiresAt(createdAt, ctx.config.server.deviceTokenTtlDays),
        current: ctx.client.kind === 'device' && ctx.client.deviceId === id,
      }),
    ),
  ),

  setPcAccess: ownerProcedure
    .meta({
      label: 'Può usare il PC',
      description: 'Let a paired owner desk use the microphone and module installs of the PC through the server',
      pageOnly: true,
    })
    .input(z.object({ id: z.number().int(), pcAccess: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const [device] = await ctx.db.select({ scope: devices.scope }).from(devices).where(eq(devices.id, input.id));
      if (!device) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such device' });
      if (input.pcAccess && device.scope !== 'owner-desk')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only an owner desk can use the PC' });
      await ctx.db.update(devices).set({ pcAccess: input.pcAccess }).where(eq(devices.id, input.id));
    }),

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
