import type { PairingCodes } from './codes.ts';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { hashToken, newToken } from '../../core/auth.ts';
import { DEVICE_SCOPES, devices } from '../../db/schema.ts';
import { ownerProcedure, publicProcedure, router } from '../../core/trpc.ts';

export function createPairingRouter(pairing: PairingCodes) {
  return router({
    session: publicProcedure.query(({ ctx }) => {
      if (ctx.client.kind === 'loopback') return { kind: 'loopback' as const };
      if (ctx.client.kind === 'device') return { kind: 'device' as const, scope: ctx.client.scope ?? 'deck' };
      if (ctx.client.kind === 'agent') return { kind: 'agent' as const };
      return { kind: 'anonymous' as const };
    }),

    createCode: ownerProcedure
      .meta({
        label: 'Genera codice di abbinamento',
        description: 'Create a one-time six-digit code, valid for two minutes, that pairs one new device',
      })
      .input(z.object({ scope: z.enum(DEVICE_SCOPES).optional() }).optional())
      .mutation(({ ctx, input }) => {
        const scope = input?.scope ?? 'deck';
        if (scope === 'owner-desk' && ctx.client.kind !== 'loopback') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only the host machine can create an owner-desk code',
          });
        }
        return pairing.create(scope);
      }),

    redeem: publicProcedure
      .meta({
        label: 'Abbina dispositivo',
        description: 'Exchange a valid pairing code for the token of a new paired device',
      })
      .input(z.object({ code: z.string().regex(/^\d{6}$/), deviceName: z.string().trim().min(1).max(40) }))
      .mutation(async ({ ctx, input }) => {
        const result = pairing.redeem(ctx.remoteAddress, input.code);
        if (!result.ok) {
          if (result.reason === 'limited')
            throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Too many wrong codes, try again in a minute' });
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid or expired code' });
        }

        const token = newToken();
        const now = new Date();
        await ctx.db.insert(devices).values({
          name: input.deviceName,
          tokenHash: hashToken(token),
          scope: result.scope,
          createdAt: now,
          lastSeenAt: now,
          lastSeenIp: ctx.remoteAddress || null,
        });
        // The only time the token exists in the clear: the database keeps its hash.
        return { token, scope: result.scope };
      }),
  });
}
