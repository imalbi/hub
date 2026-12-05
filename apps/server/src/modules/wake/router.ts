import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { protectedProcedure, router } from '../../core/trpc.ts';
import { buildMagicPacket, sendUdpPacket, WOL_PORT, type SendUdp, type WakeTargets } from './wol.ts';

// A zod enum of configured targets rejects unknown names at input validation; when none exist, `send` stays hidden
// from the palette and answers PRECONDITION_FAILED if called directly.
function targetInput(names: readonly string[]) {
  const [first, ...rest] = names;
  return z.object({ target: first === undefined ? z.string().min(1) : z.enum([first, ...rest]) });
}

export function createWakeRouter(targets: WakeTargets, send: SendUdp = sendUdpPacket) {
  const names = Object.keys(targets);
  return router({
    targets: protectedProcedure.query(() => names),
    send: protectedProcedure
      .meta({
        label: 'Accendi PC',
        description: 'Send a Wake-on-LAN magic packet to a configured target',
        pageOnly: names.length === 0,
      })
      .input(targetInput(names))
      .mutation(async ({ input }) => {
        const entry = targets[input.target];
        if (!entry) {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Unknown wake target' });
        }
        const packet = buildMagicPacket(entry.mac);
        await send(packet, WOL_PORT, entry.broadcast);
        return { target: input.target };
      }),
  });
}
