import type { PairingCodes } from './codes.ts';
import { eq } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { hasPcAccess, hashGuestToken, hashToken, isOwner, newToken } from '../../core/auth.ts';
import { DEVICE_SCOPES, devices, peers, type DeviceScope } from '../../db/schema.ts';
import { ownerProcedure, publicProcedure, router } from '../../core/trpc.ts';

export function createPairingRouter(pairing: PairingCodes) {
  return router({
    session: publicProcedure.query(async ({ ctx }) => {
      if (ctx.client.kind === 'loopback') return { kind: 'loopback' as const };
      if (ctx.client.kind === 'device')
        return {
          kind: 'device' as const,
          scope: ctx.client.scope ?? 'deck',
          pcAccess: await hasPcAccess(ctx.db, ctx.client),
        };
      if (ctx.client.kind === 'guest') return { kind: 'guest' as const };
      if (ctx.client.kind === 'agent') return { kind: 'agent' as const };
      return { kind: 'anonymous' as const };
    }),

    createCode: ownerProcedure
      .meta({
        label: 'Genera codice di abbinamento',
        description: 'Create a one-time six-digit code, valid for two minutes, that pairs one new device',
      })
      .input(z.object({ scope: z.enum([...DEVICE_SCOPES, 'node']).optional() }).optional())
      .mutation(({ ctx, input }) => {
        const scope = input?.scope ?? 'deck';
        // A guest code comes from the owner only, like a desk code.
        // A node code is host only. A desk code also comes from a paired desk (owner, 2026-12-14): an always-on
        // server's host has no screen, so the PC could otherwise never link a new desk.
        if ((scope === 'node' || (scope === 'owner-desk' && !isOwner(ctx.client))) && ctx.client.kind !== 'loopback') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only the host machine can create this code',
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
        const result = pairing.redeem(ctx.remoteAddress, input.code, 'device');
        if (!result.ok) {
          if (result.reason === 'limited')
            throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Too many wrong codes, try again in a minute' });
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid or expired code' });
        }

        const token = newToken();
        const now = new Date();
        // redeem(..., 'device') never hands back a node scope; refuse rather than mint a device token for one.
        if (result.scope === 'node') throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
        const scope: DeviceScope = result.scope;
        await ctx.db.insert(devices).values({
          name: input.deviceName,
          tokenHash: scope === 'guest' ? hashGuestToken(token) : hashToken(token),
          scope,
          createdAt: now,
          lastSeenAt: now,
          lastSeenIp: ctx.remoteAddress || null,
        });
        // The only time the token exists in the clear: the database keeps its hash.
        return { token, scope };
      }),

    redeemNode: publicProcedure
      .meta({
        label: 'Abbina nodo',
        description: 'Exchange a valid node pairing code for the token of a secondary Hub node',
      })
      .input(
        z.object({
          code: z.string().regex(/^\d{6}$/),
          nodeId: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
          name: z.string().trim().min(1).max(40),
        }),
      )
      .mutation(({ ctx, input }) => {
        const result = pairing.redeem(ctx.remoteAddress, input.code, 'node');
        if (!result.ok) {
          if (result.reason === 'limited')
            throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Too many wrong codes, try again in a minute' });
          // A wrong kind says nothing more than a wrong code, so a guesser cannot tell a node code from a device code.
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid or expired code' });
        }

        const token = newToken();
        const now = new Date();
        const expiresAt = now.getTime() + ctx.config.server.nodeTokenTtlDays * 86_400_000;
        let oldId: number | null = null;
        let hadPeers = false;
        ctx.db.transaction((tx) => {
          hadPeers = tx.select({ id: peers.id }).from(peers).limit(1).all().length > 0;
          const [existing] = tx.select().from(peers).where(eq(peers.nodeId, input.nodeId)).limit(1).all();
          oldId = existing?.id ?? null;
          if (existing) tx.delete(peers).where(eq(peers.id, existing.id)).run();
          tx.insert(peers)
            .values({
              nodeId: input.nodeId,
              name: input.name,
              role: 'secondary',
              tokenHash: hashToken(token),
              createdAt: now,
              lastSeenAt: now,
              expiresAt: new Date(expiresAt),
              lastSeenIp: ctx.remoteAddress || null,
            })
            .run();
        });
        // Re-pairing the same node id leaves one row and closes the sockets the old token opened.
        if (oldId !== null) ctx.nodeSockets?.closeAll(oldId);
        // First pairing triggers a restart so primary mounts capability proxies on boot.
        const restarting = hadPeers ? false : ctx.restart();
        return { token, nodeId: input.nodeId, expiresAt, restarting };
      }),
  });
}
