import { z } from 'zod';
import { createLiveHub } from './live.ts';
import type { NodeRole } from './config-schema.ts';
import { TRPCError } from '@trpc/server';
import { hostLocalProcedure, router } from './trpc.ts';

/** One line for the desktop bar. Hub decides what and when; the bar draws it without knowing the module. */
export const pillSchema = z.strictObject({
  id: z.string().min(1).max(80),
  icon: z.enum(['timer', 'book', 'sparkle', 'bell']),
  text: z.string().min(1).max(120),
  endsAtMs: z.number().int().positive().optional(),
  totalMs: z.number().int().positive().optional(),
  actions: z.array(z.strictObject({ id: z.string().min(1).max(40), label: z.string().min(1).max(40) })).max(2),
});
export type Pill = z.infer<typeof pillSchema>;

/**
 * The pill lives where the desktop is: the primary hands it to the PC over the node link, everybody else keeps it.
 * shortcut: one slot, the last module to speak wins; give each module its own when a second one uses it.
 */
export function createPill({
  role,
  send,
}: {
  role: NodeRole;
  send: (frame: { pill: Pill | null; sentAtMs: number }) => boolean;
}) {
  let current: Pill | null = null;
  const live = createLiveHub(() => Promise.resolve(current), null);

  function resend() {
    send({ pill: current, sentAtMs: Date.now() });
  }
  function show(next: Pill | null) {
    current = next;
    if (role === 'primary') resend();
    void live.notify();
  }
  /** The end is moved to this PC's clock, which may be some seconds away from the server's. */
  function receive({ pill, sentAtMs }: { pill: Pill | null; sentAtMs: number }) {
    show(pill?.endsAtMs === undefined ? pill : { ...pill, endsAtMs: pill.endsAtMs + Date.now() - sentAtMs });
  }
  return { show, resend, receive, state: () => current, subscribe: (signal?: AbortSignal) => live.subscribe(signal) };
}

export function createPillRouter(pill: Pick<ReturnType<typeof createPill>, 'state' | 'subscribe'>) {
  const local = hostLocalProcedure.meta({ pageOnly: true }).use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN' });
    return next();
  });
  return router({
    state: local.query(() => pill.state()),
    onState: local.subscription(({ signal }) => pill.subscribe(signal)),
  });
}
