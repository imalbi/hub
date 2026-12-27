/* oxlint-disable no-underscore-dangle -- tRPC exposes procedures and metadata through _def, as in registry.ts. */
import type { AnyRouter } from '@trpc/server';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { isClosedToCaller } from './agent-privacy.ts';
import { isOwner } from './auth.ts';
import { onDataChange } from './data-changes.ts';
import { protectedProcedure, router, type Context } from './trpc.ts';

/** Changes this close together reach a page as one message. */
const JOIN_MS = 300;

const readDefinition = z.object({
  type: z.enum(['query', 'subscription']),
  meta: z.object({ deviceForbidden: z.boolean().optional() }).optional(),
});

/** The rule of reading: a module is named only to a caller who could read something of it. */
function mayRead(app: AnyRouter, ctx: Context, name: string) {
  if (ctx.client.kind === 'agent' && isClosedToCaller(ctx, name)) return false;
  return Object.entries<unknown>(app._def.procedures).some(([path, procedure]) => {
    if (!path.startsWith(`${name}.`) || typeof procedure !== 'function' || !('_def' in procedure)) return false;
    const read = readDefinition.safeParse(procedure._def);
    return read.success && (isOwner(ctx.client) || !read.data.meta?.deviceForbidden);
  });
}

export function createChangesRouter(app: () => AnyRouter | undefined) {
  return router({
    /**
     * Names the modules whose data changed, never the data. The first, empty message says the page is listening, so
     * after a reconnection it knows to read again what it may have missed.
     */
    onData: protectedProcedure.input(z.object({ page: z.string().max(40) })).subscription(async function* ({
      ctx,
      input,
      signal,
    }) {
      const pending = new Set<string>();
      let wake: (() => void) | undefined;
      const stop = onDataChange(ctx.db, (path, page) => {
        const name = path.split('.')[0] ?? '';
        const routes = app();
        // The page that made the change reads it again by itself.
        if (page === input.page || !routes || !mayRead(routes, ctx, name)) return;
        pending.add(name);
        wake?.();
      });
      signal?.addEventListener('abort', () => wake?.());
      try {
        const ready: string[] = [];
        yield ready;
        for (;;) {
          if (signal?.aborted) return;
          if (!pending.size) await new Promise<void>((resolve) => (wake = resolve));
          if (signal?.aborted) return;
          // An abort only ends the wait early.
          await sleep(JOIN_MS, undefined, { signal }).catch(() => {});
          const names = [...pending];
          pending.clear();
          if (names.length && !signal?.aborted) yield names;
        }
      } finally {
        stop();
      }
    }),
  });
}
