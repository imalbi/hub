import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { assistantClarificationInputSchema, type AssistantAnswer, type createAssistantRouter } from './assistant.ts';
import type { AssistantTurn } from './assistant-history.ts';
import type { createVoice } from './voice.ts';
import { hostLocalProcedure, router, type Context } from './trpc.ts';

export type RemoteAssistant = {
  isConnected: () => boolean;
  ask: (text: string, signal: AbortSignal) => Promise<AssistantAnswer>;
};

export function createVoiceRouter(
  voice: ReturnType<typeof createVoice>,
  assistant: ReturnType<typeof createAssistantRouter>,
  remoteAssistant?: RemoteAssistant,
) {
  const local = hostLocalProcedure.use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN' });
    return next();
  });
  function ask(ctx: Context, clarification?: z.infer<typeof assistantClarificationInputSchema>) {
    return (text: string, signal: AbortSignal, assistantTurn?: AssistantTurn, conversationId?: string | null) => {
      if (!clarification && !assistantTurn && remoteAssistant?.isConnected()) {
        return remoteAssistant.ask(text, signal);
      }
      return assistant.createCaller({ ...ctx, assistantTurn }, { signal }).ask({
        text,
        ...(conversationId ? { conversationId } : {}),
        ...(clarification ? { clarification } : {}),
      });
    };
  }
  const conversationIdSchema = z.string().trim().min(1).max(64).optional();
  return router({
    state: local.meta({ pageOnly: true }).query(() => voice.state()),
    onState: local.subscription(({ signal }) => voice.subscribe(signal)),
    start: local
      .meta({ label: 'Parla a Hub', description: 'Start one local voice turn', pageOnly: true })
      .input(z.strictObject({ conversationId: conversationIdSchema }).optional())
      .mutation(({ ctx, input }) => voice.start(ask(ctx), undefined, false, input?.conversationId)),
    text: local
      .meta({ label: 'Scrivi a Hub', description: 'Submit one explicit text turn', pageOnly: true })
      .input(
        z.strictObject({
          text: z.string().trim().min(1).max(300),
          conversationId: conversationIdSchema,
          clarification: assistantClarificationInputSchema.optional(),
        }),
      )
      .mutation(({ ctx, input }) =>
        voice.start(ask(ctx, input.clarification), input.text, Boolean(input.clarification), input.conversationId),
      ),
    stop: local
      .meta({ label: 'Fine registrazione', description: 'Finish local speech capture', pageOnly: true })
      .mutation(() => voice.stop()),
    cancel: local
      .meta({ label: 'Interrompi voce', description: 'Cancel the current voice turn', pageOnly: true })
      .mutation(() => voice.cancel()),
    mute: local
      .meta({ label: 'Silenzia voce', description: 'Mute or unmute local voice', pageOnly: true })
      .input(z.strictObject({ muted: z.boolean() }))
      .mutation(({ input }) => voice.mute(input.muted)),
  });
}
