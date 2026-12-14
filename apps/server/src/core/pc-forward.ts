/* oxlint-disable no-underscore-dangle -- tRPC exposes procedures, inputs and metadata through _def. */
import { callTRPCProcedure, TRPCError, type AnyProcedure, type AnyRouter } from '@trpc/server';
import { z } from 'zod';
import { hasPcAccess } from './auth.ts';
import type { NodeHub } from './node-hub.ts';
import { applyMeta, createProxyLiveHub } from './node-proxy.ts';
import { router, type Context } from './trpc.ts';

type Tree = { [key: string]: AnyProcedure | Tree };

function isProcedure(value: unknown): value is AnyProcedure {
  return typeof value === 'function' && '_def' in value;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

function place(tree: Tree, segments: readonly string[], proc: AnyProcedure) {
  let cursor = tree;
  for (const key of segments.slice(0, -1)) {
    const next = cursor[key];
    if (next === undefined || isProcedure(next)) {
      const branch: Tree = {};
      cursor[key] = branch;
      cursor = branch;
    } else cursor = next;
  }
  const leaf = segments.at(-1);
  if (leaf) cursor[leaf] = proc;
}

/**
 * Wraps a PC-bound core router on the primary. The host itself (loopback) still runs the local procedure; a paired
 * owner desk with `pc_access` is forwarded to the PC as the `pc` caller; everyone else is refused. The PC's secondary
 * hands the call back to the same router under its own loopback rule (`remote-policy.ts`, `PC_CALLER_PREFIXES`).
 */
export function forwardToPc<T extends AnyRouter>(
  local: T,
  nodeHub: NodeHub,
  {
    prefix,
    timeoutMs,
    only = () => true,
    localReads = false,
  }: {
    prefix: string;
    timeoutMs: number;
    only?: (type: string, relPath: string) => boolean;
    /** A query from a caller without `pc_access` runs on the primary under the procedure's own owner rule instead of being refused. */
    localReads?: boolean;
  },
): T {
  const tree: Tree = {};
  for (const [relPath, procedure] of Object.entries<unknown>(local._def.procedures)) {
    if (!isProcedure(procedure)) continue;
    const type = procedure._def.type;
    const segments = relPath.split('.');
    if (!only(type, relPath) || (type !== 'query' && type !== 'mutation' && type !== 'subscription')) {
      place(tree, segments, procedure);
      continue;
    }
    const { proc } = applyMeta(procedure._def.meta);
    const zodInputs = procedure._def.inputs.filter((parser): parser is z.ZodType => parser instanceof z.ZodType);
    const combined = zodInputs.length > 0 ? zodInputs.reduce((acc, next) => acc.and(next)) : undefined;
    const path = `${prefix}.${relPath}`;

    async function allow(ctx: Context): Promise<'local' | 'pc'> {
      if (ctx.client.kind === 'loopback') return 'local';
      if (await hasPcAccess(ctx.db, ctx.client)) return 'pc';
      if (localReads && type === 'query') return 'local';
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the PC can do this' });
    }
    function callLocal(ctx: Context, input: unknown, signal?: AbortSignal) {
      return callTRPCProcedure({
        router: local,
        path: relPath,
        type,
        ctx,
        getRawInput: async () => input,
        signal,
        batchIndex: 0,
      });
    }

    if (type === 'subscription') {
      const liveHub = createProxyLiveHub({
        moduleName: '',
        capability: 'desktop',
        path,
        caller: { kind: 'pc' },
        nodeHub,
      });
      const stream = async function* ({ ctx, input, signal }: { ctx: Context; input: unknown; signal?: AbortSignal }) {
        if ((await allow(ctx)) === 'pc') return yield* liveHub.subscribe(signal);
        const result = await callLocal(ctx, input, signal);
        if (!isAsyncIterable(result)) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
        return yield* result;
      };
      place(tree, segments, combined ? proc.input(combined).subscription(stream) : proc.subscription(stream));
      continue;
    }
    const handle = async ({ ctx, input, signal }: { ctx: Context; input: unknown; signal?: AbortSignal }) =>
      (await allow(ctx)) === 'pc'
        ? nodeHub.request({
            moduleName: '',
            capability: 'desktop',
            path,
            kind: type,
            input,
            caller: { kind: 'pc' },
            timeoutMs,
          })
        : callLocal(ctx, input, signal);
    const typed = combined ? proc.input(combined) : proc;
    place(tree, segments, type === 'query' ? typed.query(handle) : typed.mutation(handle));
  }
  // Same procedure names with the same input and output types: only who executes them changes.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wrapper mirrors the local router's shape.
  return router(tree) as T;
}
