import { callTRPCProcedure, TRPCError, type AnyProcedure, type AnyRouter } from '@trpc/server';
import { z } from 'zod';
import { fitsBarJsonBytes } from './node-protocol.ts';
import { hostLocalProcedure, router, type Context } from './trpc.ts';
import { primaryOffline } from './errors.ts';

export type RemoteBar = {
  isConnected: () => boolean;
  call: (path: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
};

export type BarCallResult = { online: true; data?: unknown };

export const barCallInputSchema = z.strictObject({
  path: z.string().min(1),
  input: z.unknown().optional(),
});

const fromBarMetaSchema = z.object({
  fromBar: z.literal(true),
  danger: z.boolean().optional(),
  job: z.boolean().optional(),
  pageOnly: z.boolean().optional(),
  deviceForbidden: z.boolean().optional(),
});

function isProcedure(value: unknown): value is AnyProcedure {
  return typeof value === 'function' && '_def' in value;
}

/** Shared runner for standalone/primary `bar.run` and primary `bar-ask` frames. */
export async function runBarAction({
  getRouter,
  path,
  input,
  ctx,
  signal,
}: {
  getRouter: () => AnyRouter | undefined;
  path: string;
  input: unknown;
  ctx: Context;
  signal?: AbortSignal;
}): Promise<unknown> {
  const targetRouter = getRouter();
  if (!targetRouter) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Router not ready' });
  if (input !== undefined && !fitsBarJsonBytes(input)) {
    throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'Input too large' });
  }
  if (path.startsWith('bar.')) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Action not allowed from the bar' });
  }
  // oxlint-disable-next-line no-underscore-dangle -- tRPC exposes registered procedures and metadata through _def.
  const procedures = targetRouter._def.procedures;
  if (!Object.hasOwn(procedures, path)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Action not allowed from the bar' });
  }
  const procedure: unknown = procedures[path];
  if (!isProcedure(procedure)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Action not allowed from the bar' });
  }
  // oxlint-disable-next-line no-underscore-dangle -- tRPC exposes procedure type and metadata through _def.
  const def = procedure._def;
  if (def.type !== 'query' && def.type !== 'mutation') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Action not allowed from the bar' });
  }
  const meta = fromBarMetaSchema.safeParse(def.meta);
  if (!meta.success || meta.data.danger || meta.data.job || meta.data.pageOnly || meta.data.deviceForbidden) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Action not allowed from the bar' });
  }
  const data = await callTRPCProcedure({
    router: targetRouter,
    path,
    type: def.type,
    ctx,
    getRawInput: async () => input,
    signal,
    batchIndex: 0,
  });
  if (data !== undefined && !fitsBarJsonBytes(data)) {
    throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'Response too large' });
  }
  return data;
}

export function createBarRouter(getRouter: () => AnyRouter | undefined, remoteBar?: RemoteBar) {
  const local = hostLocalProcedure.use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN' });
    return next();
  });
  return router({
    run: local
      .meta({
        label: 'Azione dalla barra',
        description: 'Run an opt-in Hub action from the desktop bar.',
        pageOnly: true,
      })
      .input(barCallInputSchema)
      .mutation(async ({ ctx, input, signal }): Promise<BarCallResult> => {
        if (remoteBar) {
          // Only here nothing was sent: a link lost later keeps its own error, since the action may have run.
          if (!remoteBar.isConnected()) throw primaryOffline();
          if (input.input !== undefined && !fitsBarJsonBytes(input.input)) {
            throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'Input too large' });
          }
          const data = await remoteBar.call(input.path, input.input, signal);
          return data !== undefined ? { online: true, data } : { online: true };
        }
        const data = await runBarAction({ getRouter, path: input.path, input: input.input, ctx, signal });
        return data !== undefined ? { online: true, data } : { online: true };
      }),
  });
}
