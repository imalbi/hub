import { callTRPCProcedure, TRPCError, type AnyRouter } from '@trpc/server';
import { z } from 'zod';
import type { FastifyBaseLogger } from 'fastify';
import { callAgentAction } from './agent-action.ts';
import {
  claimBlockedText,
  claimsDoneChange,
  cloudFailedText,
  cloudLimitText,
  defaultActions,
  isQuestion,
  isRefusal,
  namesReadDomain,
  offersPath,
  notCheckedText,
  pcOffCloudText,
  proposalText,
  questionBlockedText,
  requestedModules,
} from './assistant-guard.ts';
import { assistantPrompt, specialistAssistantPrompt } from './assistant-prompt.ts';
import { assistantTools } from './assistant-tools.ts';
import { matchInstant } from './assistant-instant.ts';
import { MAX_CONTEXT_SUMMARY_CHARS, buildAssistantContextSummary, capLines } from './assistant-context.ts';
import type { RegisteredSpecialist } from './module.ts';
import { createFollowUpStreamFilter, extractFollowUp } from './assistant-followup.ts';
import type { createAssistantHistory } from './assistant-history.ts';
import type { createConfirmations } from './confirmations.ts';
import { createLlmGate, llmGate, LlmGateError } from './llm-gate.ts';
import { initialCloudPause, isCloudPaused, nextCloudPause } from './cloud-pause.ts';
import { cloudChat, localModelName, OllamaError, ollamaChat, ollamaChatStream } from './ollama.ts';
import { listActions, validateActionInput } from './registry.ts';
import { loopbackProcedure, router, type Context } from './trpc.ts';

// These actions change access or setup, which a sentence must never change.
export const deniedPrefixes = ['settings', 'agents', 'pairing', 'devices', 'confirmations'];
const yesRe = /^(?:s[iì]|ok|okay|vai|fallo|certo|procedi)(?!\p{L})/iu;

export function assistantActions(app: AnyRouter, hidden?: ReadonlySet<string>) {
  return listActions(app, hidden).filter(
    (action) =>
      ((action.kind === 'mutation' && !action.pageOnly) || (action.kind === 'query' && action.assistantRead)) &&
      action.path.replaceAll('.', '_') !== clarifyName &&
      action.path.replaceAll('.', '_') !== answerName &&
      action.assistant &&
      !deniedPrefixes.includes(action.path.split('.')[0] ?? ''),
  );
}

// Ollama unloads after 5 minutes by default; the palette is opened less often than that.
const keepAlive = '30m';
// Safe context budget for the cloud model (Qwen4); requests above it go to the local path.
const cloudPromptTokens = 24_000;
const clarifyName = 'hub_askClarification';
const answerName = 'hub_answer';
const questionSchema = z.strictObject({ question: z.string().trim().min(1).max(300) });
const answerSchema = z.strictObject({ text: z.string().trim().min(1).max(6000) });
const pendingSchema = z.object({ status: z.literal('awaiting confirmation'), id: z.string() });
const actionErrorSchema = z.object({ error: z.string() });
const playByNameResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('playing'),
    song: z.object({ id: z.string(), title: z.string(), artist: z.string() }),
  }),
  z.object({ status: z.literal('none'), query: z.string() }),
  z.object({
    status: z.literal('multiple'),
    query: z.string(),
    matches: z.array(z.object({ id: z.string(), title: z.string(), artist: z.string() })).min(2),
  }),
]);

function musicChoiceQuestion(matches: ReadonlyArray<{ title: string; artist: string }>) {
  const prefix = 'Quale brano vuoi riprodurre? ';
  const items: string[] = [];
  for (const match of matches) {
    const label = match.artist ? `${match.title} (${match.artist})` : match.title;
    const next = items.length ? `${items.join(', ')}, ${label}` : label;
    if (prefix.length + next.length > 299) break;
    items.push(label);
  }
  return items.length ? `${prefix}${items.join(', ')}` : 'Quale brano vuoi riprodurre?';
}
function musicChoiceOptions(matches: ReadonlyArray<{ title: string; artist: string }>): AssistantOption[] {
  const options: AssistantOption[] = [];
  for (const match of matches) {
    const label = match.title.trim().slice(0, 120).trim();
    if (!label) continue;
    const detail = match.artist.trim().slice(0, 80).trim();
    const reply = (detail ? `${label} - ${detail}` : label).slice(0, 300).trim();
    options.push(detail ? { label, detail, reply } : { label, reply });
    if (options.length === 5) break;
  }
  return options;
}

const assistantOptionSchema = z.strictObject({
  label: z.string().trim().min(1).max(120),
  detail: z.string().trim().min(1).max(80).optional(),
  reply: z.string().trim().min(1).max(300),
});

const assistantStepSchema = z.strictObject({
  path: z.string(),
  label: z.string(),
  status: z.enum(['done', 'awaiting confirmation', 'refused', 'failed', 'skipped']),
  result: z.string().optional(),
  confirmationId: z.string().optional(),
});

export const assistantClarificationInputSchema = z.strictObject({
  question: z.string().trim().min(1).max(300),
  reply: z.string().trim().min(1).max(300),
  historyId: z.number().int().positive().nullable().optional(),
});

export const assistantAnswerSchema = z.strictObject({
  steps: z.array(assistantStepSchema),
  text: z.string().optional(),
  followUp: z.string().optional(),
  clarification: z.string().optional(),
  options: z.array(assistantOptionSchema).max(5).optional(),
  historyId: z.number().int().positive().nullable().optional(),
  cloud: z.boolean().optional(),
});

export const askInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(300),
  conversationId: z.string().trim().min(1).max(64).optional(),
  clarification: assistantClarificationInputSchema.optional(),
  specialist: z.string().trim().min(1).max(40).optional(),
});

export const askStreamInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(300),
  conversationId: z.string().trim().min(1).max(64).optional(),
  clarification: assistantClarificationInputSchema.optional(),
  specialist: z.string().trim().min(1).max(40).optional(),
  requestId: z.string().uuid(),
});

export const assistantStreamEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('chunk'), text: z.string() }),
  z.strictObject({ type: z.literal('done'), answer: assistantAnswerSchema }),
]);

export type AssistantOption = z.infer<typeof assistantOptionSchema>;
type AssistantStep = z.infer<typeof assistantStepSchema>;
export type AssistantAnswer = z.infer<typeof assistantAnswerSchema>;
export type AssistantStreamEvent = z.infer<typeof assistantStreamEventSchema>;

function isPeerOfflineError(error: unknown): error is TRPCError {
  return error instanceof TRPCError && error.code === 'PRECONDITION_FAILED' && error.message === 'Peer node offline';
}

class CloudPausedError extends Error {}

// A 429, pause, or per-minute cap: the cloud is there but refuses, which the owner can only wait out.
function isCloudLimit(error: unknown) {
  return (
    error instanceof CloudPausedError ||
    (error instanceof OllamaError && error.status === 429) ||
    (error instanceof LlmGateError && error.reason === 'cap')
  );
}

type CloudFailure = {
  kind: 'timeout' | 'limit' | 'paused' | 'network' | 'http';
  status?: number;
  detail?: string;
};

function classifyCloudFailure(error: unknown): CloudFailure {
  if (error instanceof CloudPausedError) return { kind: 'paused' };
  if (error instanceof LlmGateError) {
    return { kind: error.reason === 'timeout' ? 'timeout' : 'limit' };
  }
  if (error instanceof OllamaError) {
    if (error.status === 429) {
      return { kind: 'limit', status: 429, ...(error.detail !== undefined ? { detail: error.detail } : {}) };
    }
    if (error.status !== undefined) {
      return { kind: 'http', status: error.status, ...(error.detail !== undefined ? { detail: error.detail } : {}) };
    }
    return { kind: 'network' };
  }
  return { kind: 'network' };
}

function boundedResult(value: unknown) {
  try {
    const text = JSON.stringify(value) ?? 'null';
    return text.length > 4000 ? `${text.slice(0, 4000)} …` : text;
  } catch {
    return 'Risultato non rappresentabile.';
  }
}

function estimateTokens(text: string) {
  return Math.ceil(text.length / 3);
}

export function buildConversationMessages(
  turns: ReadonlyArray<{ request: string; outcome: string }>,
  budgetTokens: number,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const recent = turns.slice(-6);
  const kept: Array<{ request: string; outcome: string }> = [];
  let used = 0;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const turn = recent[index];
    if (!turn) continue;
    const cost = estimateTokens(turn.request) + estimateTokens(turn.outcome) + 8;
    if (used + cost > budgetTokens) break;
    used += cost;
    kept.push(turn);
  }
  kept.reverse();
  return kept.flatMap((turn) => [
    { role: 'user' as const, content: turn.request },
    { role: 'assistant' as const, content: turn.outcome },
  ]);
}

// 5 min TTL lets a backgrounded phone reconnect and replay without holding answers long;
// 50-entry cap bounds RAM; 2 s detach grace spans wsLink initial reconnect without delaying Stop on PC.
const STREAM_RUN_TTL_MS = 5 * 60_000;
const STREAM_RUN_MAX_ENTRIES = 50;
const STREAM_DETACH_GRACE_MS = 2_000;

export type AssistantStreamOptions = {
  detachGraceMs?: number;
  runTtlMs?: number;
  maxRuns?: number;
};

type StreamRun = {
  key: string;
  controller: AbortController;
  chunks: string[];
  answer?: AssistantAnswer;
  error?: unknown;
  hasError: boolean;
  finished: boolean;
  finishedAt: number | null;
  subscribers: Set<() => void>;
  abortTimer: ReturnType<typeof setTimeout> | null;
  expireTimer: ReturnType<typeof setTimeout> | null;
};

function callerKey(client: Context['client']): string {
  if (client.kind === 'device') return `device:${client.deviceId}`;
  if (client.kind === 'agent') return `agent:${client.agentId}`;
  return client.kind;
}

function clearRunTimers(run: StreamRun) {
  if (run.abortTimer !== null) {
    clearTimeout(run.abortTimer);
    run.abortTimer = null;
  }
  if (run.expireTimer !== null) {
    clearTimeout(run.expireTimer);
    run.expireTimer = null;
  }
}

export function createAssistantRouter(
  app: () => AnyRouter,
  confirmations: ReturnType<typeof createConfirmations>,
  fetcher: typeof fetch,
  log: Pick<FastifyBaseLogger, 'warn'>,
  gate = llmGate,
  history: ReturnType<typeof createAssistantHistory>,
  hidden: () => ReadonlySet<string> | Promise<ReadonlySet<string>> = () => new Set(),
  streamOptions?: AssistantStreamOptions,
  specialists?: ReadonlyMap<string, RegisteredSpecialist>,
) {
  const detachGraceMs = streamOptions?.detachGraceMs ?? STREAM_DETACH_GRACE_MS;
  const runTtlMs = streamOptions?.runTtlMs ?? STREAM_RUN_TTL_MS;
  const maxRuns = streamOptions?.maxRuns ?? STREAM_RUN_MAX_ENTRIES;
  const streamRuns = new Map<string, StreamRun>();
  // Rolling 60 s window and in-memory 429 pause; a restart clears both.
  const cloudGate = createLlmGate(undefined, { windowMs: 60_000 });
  let cloudPause = initialCloudPause;

  async function runCloud<T>(perMinute: number, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const logFailure = (failure: CloudFailure) => {
      log.warn(
        {
          event: 'assistant.cloud.failed',
          kind: failure.kind,
          ...(failure.status !== undefined ? { status: failure.status } : {}),
          ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
        },
        'Assistant cloud model unavailable; using the local path',
      );
    };
    if (isCloudPaused(cloudPause, Date.now())) {
      logFailure({ kind: 'paused' });
      throw new CloudPausedError();
    }
    try {
      return await cloudGate(
        perMinute,
        async (signal) => {
          if (isCloudPaused(cloudPause, Date.now())) throw new CloudPausedError();
          try {
            const result = await call(signal);
            cloudPause = nextCloudPause(cloudPause, Date.now(), 'ok');
            return result;
          } catch (error) {
            if (error instanceof OllamaError && error.status === 429) {
              cloudPause = nextCloudPause(cloudPause, Date.now(), '429');
            }
            throw error;
          }
        },
        { front: true },
      );
    } catch (error) {
      logFailure(classifyCloudFailure(error));
      throw error;
    }
  }

  function sweepExpiredRuns(now: number) {
    for (const [key, run] of streamRuns) {
      if (run.finishedAt !== null && now - run.finishedAt >= runTtlMs) {
        clearRunTimers(run);
        streamRuns.delete(key);
      }
    }
  }

  function evictIfFull() {
    while (streamRuns.size >= maxRuns) {
      let victim: StreamRun | undefined;
      for (const candidate of streamRuns.values()) {
        if (candidate.finishedAt === null) continue;
        if (!victim || candidate.finishedAt < (victim.finishedAt ?? Infinity)) {
          victim = candidate;
        }
      }
      if (!victim) victim = streamRuns.values().next().value;
      if (!victim) break;
      clearRunTimers(victim);
      streamRuns.delete(victim.key);
    }
  }

  const local = loopbackProcedure.use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN' });
    return next();
  });

  async function runAsk(
    ctx: Context,
    input: z.infer<typeof askInputSchema>,
    requestSignal?: AbortSignal,
    onChunk?: (chunk: string) => void,
  ): Promise<AssistantAnswer> {
    const config = ctx.config.assistant;
    if (!config.enabled) throw new TRPCError({ code: 'PRECONDITION_FAILED' });
    const activeSpecialist = input.specialist ? specialists?.get(input.specialist) : undefined;
    if (input.specialist && !activeSpecialist) {
      throw new TRPCError({ code: 'NOT_FOUND', message: `Unknown specialist: ${input.specialist}` });
    }
    // Only the desk and deck chat own the active conversation: a script's ids stay apart (see `conversationKey`).
    const external = ctx.viaHostToken === true || ctx.client.kind === 'agent';
    const rawConversationId =
      input.conversationId ??
      (activeSpecialist ? history.currentThreadConversationId(activeSpecialist.name) : undefined);
    const conversationId =
      rawConversationId === undefined ? undefined : history.conversationKey(rawConversationId, external);
    const turn =
      ctx.assistantTurn ??
      (input.clarification && input.clarification.historyId !== undefined
        ? history.resume(
            input.clarification.historyId,
            input.text,
            input.clarification.question,
            input.clarification.reply,
          )
        : history.begin('text', input.text, conversationId ?? null));
    turn.update({
      request: input.text,
      ...(input.clarification
        ? {
            question: input.clarification.question,
            reply: input.clarification.reply,
          }
        : {}),
    });
    const stopPlanning = turn.time('planningMs');
    let stopExecution: (() => void) | undefined;
    const steps: AssistantStep[] = [];
    let viaCloud = false;
    function respond(status: Parameters<typeof turn.update>[0]['status'], result: AssistantAnswer): AssistantAnswer {
      turn.update({
        status,
        actions: steps.map(({ path, status }) => ({ path, status })),
        outcome: result.text ?? null,
        followUp: result.followUp ?? null,
        ...(result.clarification ? { question: result.clarification } : {}),
      });
      return { ...result, ...(viaCloud ? { cloud: true } : {}), historyId: turn.id };
    }
    try {
      const allActions = assistantActions(app(), await hidden());
      if (!input.clarification && !activeSpecialist) {
        const instant = matchInstant(input.text);
        const instantAction = instant
          ? allActions.find((action) => action.path === instant.path && action.kind === 'mutation')
          : undefined;
        if (instant && instantAction) {
          stopPlanning();
          stopExecution = turn.time('executionMs');
          const result = await callAgentAction(
            app(),
            confirmations,
            ctx,
            { kind: 'agent', agentId: 0, name: 'assistente' },
            instantAction.path,
            instant.args,
            { propose: instantAction.propose },
          );
          const pending = pendingSchema.safeParse(result.result);
          const stepStatus = result.isError ? 'failed' : pending.success ? 'awaiting confirmation' : 'done';
          steps.push({
            path: instantAction.path,
            label: instantAction.label,
            status: stepStatus,
            result: boundedResult(result.result),
            ...(pending.success ? { confirmationId: pending.data.id } : {}),
          });
          turn.update({ actions: steps.map(({ path, status }) => ({ path, status })) });
          if (result.isError) {
            const parsedError = actionErrorSchema.safeParse(result.result);
            const cause = parsedError.success
              ? (parsedError.data.error
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .find((line) => line.length > 0) ?? '')
              : '';
            return respond('action_failed', {
              steps,
              text: cause ? `Non ci sono riuscito: ${cause}` : instant.reply(false),
            });
          }
          if (pending.success) {
            return respond('awaiting_confirmation', { steps, text: proposalText });
          }
          return respond('success', { steps, text: instant.reply(true) });
        }
      }
      const recentTurns = conversationId ? history.recentContextTurns(conversationId, turn.id, 6) : [];
      // "Sì" to "Non l'ho fatto. Vuoi che lo faccia?" means the request before it: run that one again (turn 90).
      const last = recentTurns[0];
      const asked =
        last && last.outcome === claimBlockedText && yesRe.test(input.text.trim()) ? last.request : input.text;
      // A question runs reads only: mutations are not even offered, and one the model names anyway is dropped.
      const questionTurn = isQuestion(asked);
      const questionActions = questionTurn ? allActions.filter((action) => action.kind === 'query') : allActions;
      // One filter for the local and the cloud model: the modules the request names, else a small default set.
      const request = `${asked} ${input.clarification?.reply ?? ''}`;
      function namedIn(text: string) {
        const modules = requestedModules(text);
        // A module called by its own name ("hue", "audio") is named too.
        for (const action of questionActions) {
          const module = action.path.split('.')[0] ?? '';
          if (new RegExp(`(?<!\\p{L})${module}(?!\\p{L})`, 'iu').test(text)) modules.add(module);
        }
        return modules;
      }
      const named = namedIn(request);
      // A follow-up ("nel modulo non ci sono?") keeps the modules of the last 2 requests of its conversation.
      for (const earlier of recentTurns.slice(-2)) for (const module of namedIn(earlier.request)) named.add(module);
      // Specialists see only their own module actions; the general chat keeps its existing filter.
      const actions = activeSpecialist
        ? questionActions.filter((action) => action.path.startsWith(`${activeSpecialist.name}.`))
        : questionTurn
          ? questionActions
          : questionActions.filter((action) =>
              named.size > 0
                ? offersPath(named, action.path)
                : action.kind === 'query' || defaultActions.has(action.path),
            );
      const isMutationCall = (name: string) =>
        allActions.some((action) => action.kind === 'mutation' && action.path.replaceAll('.', '_') === name);
      const tools = assistantTools(actions);
      tools.push(
        {
          type: 'function',
          function: {
            name: clarifyName,
            description: 'Ask one concise question before acting when the request or a target is ambiguous.',
            parameters: z.toJSONSchema(questionSchema),
          },
        },
        {
          type: 'function',
          function: {
            name: answerName,
            description:
              'Reply to the user in plain Italian text (no Markdown) using only the Hub summary or tool results.',
            parameters: z.toJSONSchema(answerSchema),
          },
        },
      );
      const clarify = (question: string, options?: AssistantOption[]) =>
        respond(input.clarification ? 'no_action' : 'clarification', {
          steps,
          ...(input.clarification
            ? { text: `Nessuna azione eseguita. ${question}` }
            : { clarification: question, ...(options?.length ? { options } : {}) }),
        });
      const now = new Date();
      let contextSummary: string;
      let systemPrompt: string;
      if (activeSpecialist) {
        const rawContext = activeSpecialist.context ? await activeSpecialist.context() : '';
        contextSummary = rawContext ? capLines(rawContext.split('\n'), MAX_CONTEXT_SUMMARY_CHARS) : '';
        systemPrompt = specialistAssistantPrompt(now, activeSpecialist.prompt, contextSummary);
      } else {
        contextSummary = await buildAssistantContextSummary({
          db: ctx.db,
          router: app(),
          ctx,
          availablePaths: new Set(allActions.map((action) => action.path)),
          now,
          signal: requestSignal,
        });
        systemPrompt = assistantPrompt(now, contextSummary);
      }
      const basePromptTokens =
        estimateTokens(systemPrompt) +
        estimateTokens(JSON.stringify(tools)) +
        estimateTokens(asked) +
        (input.clarification
          ? estimateTokens(input.clarification.question) + estimateTokens(input.clarification.reply)
          : 0) +
        32;
      const budgetTokens = Math.max(0, config.numCtx - 512 - basePromptTokens);
      const contextMessages = buildConversationMessages(recentTurns, budgetTokens);
      const messages: Parameters<typeof ollamaChat>[1]['messages'] = [
        { role: 'system', content: systemPrompt },
        ...contextMessages,
        { role: 'user', content: asked },
      ];
      if (input.clarification) {
        messages.push(
          { role: 'assistant', content: input.clarification.question },
          { role: 'user', content: input.clarification.reply },
        );
      }
      const chatTimeoutMs = localModelName(config.model) !== undefined ? 120_000 : 30_000;
      const cloud = config.cloud;
      const cloudSource = cloud.url && cloud.apiKey && cloud.model ? buildCloudSource() : undefined;
      type Source = { cloud: boolean; tools: typeof tools; messages: typeof messages; offered: typeof actions };
      // The cloud gets the same tool set as the local model (a small default one for an unnamed request), if it fits the provider's token cap.
      function buildCloudSource(): Source | undefined {
        if (actions.length === 0) return undefined;
        const fits = (list: typeof messages) =>
          estimateTokens(JSON.stringify(tools)) + estimateTokens(JSON.stringify(list)) <= cloudPromptTokens;
        const withoutContext = [...messages.slice(0, 1), ...messages.slice(1 + contextMessages.length)];
        const cloudMessages = [messages, withoutContext].find(fits);
        return cloudMessages && { cloud: true, tools, messages: cloudMessages, offered: actions };
      }
      const localSource: Source = { cloud: false, tools, messages, offered: actions };
      function plan(source: Source) {
        const work = async (signal: AbortSignal) => {
          const merged = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
          const proposal = source.cloud
            ? await cloudChat(
                fetcher,
                {
                  model: cloud.model,
                  numCtx: config.numCtx,
                  signal: merged,
                  messages: source.messages,
                  tools: source.tools,
                  toolChoice: 'required',
                },
                { url: cloud.url, apiKey: cloud.apiKey ?? '' },
              )
            : await ollamaChat(fetcher, {
                model: config.model,
                numCtx: config.numCtx,
                signal: merged,
                messages: source.messages,
                tools: source.tools,
                toolChoice: 'required',
                keepAlive,
              });
          const dropped = questionTurn ? proposal.calls.filter((call) => isMutationCall(call.function.name)) : [];
          const kept = questionTurn
            ? proposal.calls.filter((call) => !isMutationCall(call.function.name))
            : proposal.calls;
          const prepared = kept.map((call) => {
            const matching = source.offered.filter((item) => item.path.replaceAll('.', '_') === call.function.name);
            const args = { ...call.function.arguments };
            delete args.confirmed;
            return { args, action: matching.length === 1 ? matching[0] : undefined };
          });
          let valid = kept.length <= 3;
          if (valid && !kept.some((call) => call.function.name === clarifyName || call.function.name === answerName)) {
            try {
              for (const { action, args } of prepared) {
                if (!action) throw new Error('Unavailable action');
                await validateActionInput(app(), action.path, action.danger ? { ...args, confirmed: true } : args);
              }
            } catch {
              valid = false;
            }
          }
          return { ...proposal, calls: kept, blocked: dropped.length, prepared, valid };
        };
        return source.cloud
          ? runCloud(cloud.perMinute, work)
          : gate(0, work, { counted: false, front: true, timeoutMs: chatTimeoutMs });
      }
      let cloudTried = false;
      let cloudLimited = false;
      // A cap, a 429 or any provider error falls back to the local model, or the PC-off reply.
      async function tryCloud() {
        if (!cloudSource) return undefined;
        cloudTried = true;
        try {
          const result = await plan(cloudSource);
          viaCloud = true;
          return result;
        } catch (error) {
          cloudLimited = isCloudLimit(error);
          return undefined;
        }
      }
      // In preferred mode, every turn tries the cloud first; fallback tries it only when the PC is offline.
      let answer = cloud.mode === 'preferred' ? await tryCloud() : undefined;
      if (!answer) {
        try {
          answer = await plan(localSource);
        } catch (error) {
          if (isPeerOfflineError(error)) {
            answer = cloudTried ? undefined : await tryCloud();
            // No cloud configured, or the request does not fit it: the web app words the error as "PC spento".
            if (!answer && !cloudTried) throw error;
            if (!answer)
              return respond('model_unavailable', {
                steps: [],
                text: cloudLimited ? cloudLimitText : pcOffCloudText,
              });
          } else {
            return respond(requestSignal?.aborted ? 'cancelled' : 'model_unavailable', {
              steps: [],
              text: requestSignal?.aborted ? 'Richiesta interrotta.' : 'Il modello locale non è disponibile.',
            });
          }
        }
      }
      turn.update({
        unknownTools: answer.calls
          .filter(
            (call, index) =>
              call.function.name !== clarifyName &&
              call.function.name !== answerName &&
              !answer.prepared[index]?.action,
          )
          .map((call) => call.function.name),
      });
      if (!viaCloud && (answer.promptEvalCount === undefined || answer.promptEvalCount >= config.numCtx - 512))
        return respond('no_action', {
          steps: [],
          text: 'Troppe azioni per il modello: alza il contesto in Impostazioni',
        });
      if (requestSignal?.aborted) return respond('cancelled', { steps, text: 'Richiesta interrotta.' });
      if (answer.blocked > 0) {
        log.warn({ event: 'assistant.blocked_mutation' }, 'Assistant question tried to run a mutation; dropped');
        if (answer.calls.length === 0) return respond('no_action', { steps, text: questionBlockedText });
      }
      const clarificationCalls = answer.calls.filter((call) => call.function.name === clarifyName);
      if (clarificationCalls.length) {
        const question = questionSchema.safeParse(clarificationCalls[0]?.function.arguments);
        return clarify(
          answer.calls.length === 1 && question.success
            ? question.data.question
            : 'Quale singola operazione vuoi eseguire?',
        );
      }
      const answerCalls = answer.calls.filter((call) => call.function.name === answerName);
      if (answerCalls.length) {
        const reply = answerSchema.safeParse(answerCalls[0]?.function.arguments);
        if (answer.calls.length !== 1 || !reply.success) {
          return clarify('Quale singola operazione vuoi eseguire?');
        }
        const parsedAnswer = extractFollowUp(reply.data.text);
        let plainAnswer = parsedAnswer.text.trim();
        let plainFollowUp = plainAnswer ? parsedAnswer.followUp : undefined;
        let blockedPlain = false;
        if (plainAnswer && claimsDoneChange(plainAnswer)) {
          log.warn({ event: 'assistant.blocked_claim' }, 'Assistant claimed a change with no action; replaced');
          plainAnswer = claimBlockedText;
          plainFollowUp = undefined;
          blockedPlain = true;
        }
        if (!plainAnswer) {
          return respond('unsupported', { steps, text: `Non so ancora farlo: ${input.text}` });
        }
        onChunk?.(plainAnswer);
        return respond(blockedPlain ? 'no_action' : 'answered', {
          steps,
          text: plainAnswer,
          ...(plainFollowUp ? { followUp: plainFollowUp } : {}),
        });
      }
      if (answer.calls.length > 3) return clarify('Puoi limitare la richiesta a tre azioni?');
      if (!answer.valid)
        return clarify('Puoi precisare le azioni e i valori da usare? Nessuna azione è stata eseguita.');
      const calls = answer.prepared;
      stopPlanning();
      if (calls.length) stopExecution = turn.time('executionMs');
      let stopped = false;
      const executedReads: Array<{
        name: string;
        arguments: Record<string, unknown>;
        content: string;
        ok: boolean;
      }> = [];
      let proposed = 0;
      let musicAnswer: string | undefined;
      let musicClarification: string | undefined;
      let musicOptions: AssistantOption[] | undefined;
      for (const { action, args } of calls) {
        if (!action) continue;
        if (stopped || requestSignal?.aborted) {
          steps.push({ path: action.path, label: action.label, status: 'skipped' });
          continue;
        }
        if (action.kind === 'query') {
          let value: unknown;
          let isError = false;
          try {
            value = await callTRPCProcedure({
              router: app(),
              path: action.path,
              type: 'query',
              ctx,
              getRawInput: async () => (action.schema === null ? undefined : args),
              signal: requestSignal,
              batchIndex: 0,
            });
          } catch (error) {
            isError = true;
            value = {
              error: error instanceof TRPCError && error.cause === undefined ? error.message : 'Query failed',
            };
          }
          const content = boundedResult(value);
          steps.push({
            path: action.path,
            label: action.label,
            status: isError ? 'failed' : 'done',
            result: content,
          });
          executedReads.push({ name: action.path.replaceAll('.', '_'), arguments: args, content, ok: !isError });
          turn.update({ actions: steps.map(({ path, status }) => ({ path, status })) });
          stopped = isError;
          continue;
        }
        const result = await callAgentAction(
          app(),
          confirmations,
          ctx,
          { kind: 'agent', agentId: 0, name: 'assistente' },
          action.path,
          args,
          { propose: action.propose },
        );
        const pending = pendingSchema.safeParse(result.result);
        const stepStatus = result.isError ? 'failed' : pending.success ? 'awaiting confirmation' : 'done';
        steps.push({
          path: action.path,
          label: action.label,
          status: stepStatus,
          result: boundedResult(result.result),
          ...(pending.success ? { confirmationId: pending.data.id } : {}),
        });
        if (action.propose && pending.success) proposed += 1;
        if (action.path === 'music.playByName' && stepStatus === 'done') {
          const played = playByNameResultSchema.safeParse(result.result);
          if (played.success) {
            if (played.data.status === 'playing') {
              const { title, artist } = played.data.song;
              musicAnswer = artist ? `Riproduco "${title}" di ${artist}.` : `Riproduco "${title}".`;
            } else if (played.data.status === 'none') {
              musicAnswer = `Nessun brano trovato per "${played.data.query}".`;
            } else {
              musicClarification = musicChoiceQuestion(played.data.matches);
              musicOptions = musicChoiceOptions(played.data.matches);
              stopped = true;
            }
          }
        }
        turn.update({ actions: steps.map(({ path, status }) => ({ path, status })) });
        stopped = stopped || result.isError || pending.success;
      }
      if (musicClarification && !requestSignal?.aborted) return clarify(musicClarification, musicOptions);
      let answerText: string | undefined;
      let readFollowUp: string | undefined;
      if (
        executedReads.some((entry) => entry.ok) &&
        !requestSignal?.aborted &&
        !steps.some((step) => step.status === 'awaiting confirmation')
      ) {
        let reply;
        try {
          const readMessages: typeof messages = [
            ...(viaCloud && cloudSource ? cloudSource.messages : messages),
            {
              role: 'assistant',
              content: answer.text,
              tool_calls: executedReads.map(({ name, arguments: readArgs }) => ({
                function: { name, arguments: readArgs },
              })),
            },
            ...executedReads.map(({ name, content }) => ({
              role: 'tool' as const,
              tool_name: name,
              content,
            })),
          ];
          if (viaCloud) {
            reply = await runCloud(cloud.perMinute, (signal) =>
              cloudChat(
                fetcher,
                {
                  model: cloud.model,
                  numCtx: config.numCtx,
                  signal: requestSignal ? AbortSignal.any([signal, requestSignal]) : signal,
                  messages: readMessages,
                  tools: cloudSource?.tools,
                  toolChoice: 'none',
                },
                { url: cloud.url, apiKey: cloud.apiKey ?? '' },
              ),
            );
          } else {
            const filter = onChunk ? createFollowUpStreamFilter(onChunk) : undefined;
            reply = await gate(
              0,
              (signal) =>
                ollamaChatStream(fetcher, {
                  model: config.model,
                  numCtx: config.numCtx,
                  signal: requestSignal ? AbortSignal.any([signal, requestSignal]) : signal,
                  messages: readMessages,
                  keepAlive,
                  onChunk: filter?.push,
                }),
              { counted: false, front: true, timeoutMs: chatTimeoutMs },
            );
            filter?.flush();
          }
        } catch (error) {
          if (isPeerOfflineError(error)) throw error;
          const unavailable = viaCloud
            ? isCloudLimit(error)
              ? cloudLimitText
              : cloudFailedText
            : 'Il modello locale non è disponibile.';
          return respond(requestSignal?.aborted ? 'cancelled' : 'model_unavailable', {
            steps,
            text: requestSignal?.aborted ? 'Richiesta interrotta.' : unavailable,
          });
        }
        if (requestSignal?.aborted)
          return respond('cancelled', {
            steps,
            text: 'Richiesta interrotta. Le azioni già concluse restano eseguite.',
          });
        if (!viaCloud && (reply.promptEvalCount === undefined || reply.promptEvalCount >= config.numCtx - 512))
          return respond('no_action', {
            steps,
            text: 'Troppe azioni per il modello: alza il contesto in Impostazioni',
          });
        const parsedRead = extractFollowUp(reply.text);
        const readBody = parsedRead.text.trim();
        answerText = readBody || 'Nessuna informazione trovata.';
        readFollowUp = readBody ? parsedRead.followUp : undefined;
        if (viaCloud && readBody) onChunk?.(answerText);
      } else if (executedReads.length > 0 && executedReads.every((entry) => !entry.ok)) {
        answerText = 'Non sono riuscito a leggere i dati richiesti.';
      } else if (proposed > 0 && !requestSignal?.aborted && !steps.some((step) => step.status === 'failed')) {
        answerText = proposalText;
      } else if (
        musicAnswer &&
        !requestSignal?.aborted &&
        !steps.some((step) => step.status === 'failed' || step.status === 'awaiting confirmation')
      ) {
        answerText = musicAnswer;
      }
      const parsedPlain = steps.length === 0 ? extractFollowUp(answer.text) : { text: '' };
      let plainAnswer = parsedPlain.text.trim();
      let plainFollowUp = plainAnswer ? parsedPlain.followUp : undefined;
      let blockedPlain = false;
      if (plainAnswer && claimsDoneChange(plainAnswer)) {
        log.warn({ event: 'assistant.blocked_claim' }, 'Assistant claimed a change with no action; replaced');
        plainAnswer = claimBlockedText;
        plainFollowUp = undefined;
        blockedPlain = true;
      } else if (plainAnswer && namesReadDomain(asked) && !isRefusal(plainAnswer)) {
        log.warn({ event: 'assistant.unchecked_answer' }, 'Assistant answered about Hub data with no read; replaced');
        plainAnswer = notCheckedText;
        plainFollowUp = undefined;
        blockedPlain = true;
      } else if (plainAnswer) {
        log.warn(
          { event: 'assistant.blocked_free_text' },
          'Assistant answered with free text instead of a tool; replaced',
        );
        plainAnswer = notCheckedText;
        plainFollowUp = undefined;
        blockedPlain = true;
      }
      const status = blockedPlain
        ? 'no_action'
        : requestSignal?.aborted
          ? 'cancelled'
          : steps.some((step) => step.status === 'failed')
            ? 'action_failed'
            : steps.some((step) => step.status === 'awaiting confirmation')
              ? 'awaiting_confirmation'
              : steps.length
                ? 'success'
                : plainAnswer
                  ? 'answered'
                  : 'unsupported';
      if ((status === 'answered' || blockedPlain) && plainAnswer) {
        onChunk?.(plainAnswer);
      }
      const finalFollowUp =
        !requestSignal?.aborted && !blockedPlain
          ? status === 'success'
            ? readFollowUp
            : status === 'answered'
              ? plainFollowUp
              : undefined
          : undefined;
      return respond(status, {
        steps,
        ...(answerText ? { text: answerText } : {}),
        ...(steps.length === 0 ? { text: plainAnswer || `Non so ancora farlo: ${input.text}` } : {}),
        ...(finalFollowUp ? { followUp: finalFollowUp } : {}),
        ...(requestSignal?.aborted
          ? {
              text: steps.length
                ? 'Richiesta interrotta. Le azioni già concluse restano eseguite.'
                : 'Richiesta interrotta.',
            }
          : {}),
      });
    } catch (error) {
      turn.update({
        status: requestSignal?.aborted
          ? 'cancelled'
          : isPeerOfflineError(error)
            ? 'model_unavailable'
            : 'action_failed',
        actions: steps.map(({ path, status }) => ({ path, status })),
      });
      throw error;
    } finally {
      stopPlanning();
      stopExecution?.();
      if (!ctx.assistantTurn) turn.finish();
    }
  }

  return router({
    history: local.meta({ pageOnly: true }).query(() => history.list()),
    conversation: local.meta({ pageOnly: true }).query(() => {
      const conversationId = history.currentConversationId();
      return { conversationId, turns: history.conversationTurns(conversationId) };
    }),
    newConversation: local
      .meta({ label: 'Nuova conversazione', description: 'Start a new assistant conversation', pageOnly: true })
      .mutation(() => history.newConversation()),
    thread: local
      .meta({ pageOnly: true })
      .input(z.object({ writer: z.string().trim().min(1).max(40) }))
      .query(({ input }) => history.readThreadHistory(input.writer)),
    newThread: local
      .meta({
        label: 'Nuova conversazione specialista',
        description: 'Start a new conversation in a specialist thread',
        pageOnly: true,
      })
      .input(z.object({ writer: z.string().trim().min(1).max(40) }))
      .mutation(({ input }) => history.newThreadConversation(input.writer)),
    removeHistory: local
      .meta({
        label: 'Elimina richiesta',
        description: 'Delete one local assistant request',
        pageOnly: true,
        danger: true,
      })
      .input(z.object({ id: z.number().int().positive(), confirmed: z.literal(true) }))
      .mutation(({ input }) => {
        history.remove(input.id);
        return { ok: true };
      }),
    clearHistory: local
      .meta({
        label: 'Elimina storico richieste',
        description: 'Delete local assistant request history',
        pageOnly: true,
        danger: true,
      })
      .input(z.object({ confirmed: z.literal(true) }))
      .mutation(() => {
        history.clear();
        return { ok: true };
      }),
    state: loopbackProcedure.query(({ ctx }) => {
      const { enabled, cloud } = ctx.config.assistant;
      return { enabled, cloud: Boolean(cloud.url && cloud.apiKey && cloud.model) };
    }),
    // Opening the palette loads the model while the sentence is typed: an empty `messages` list only loads it.
    warm: loopbackProcedure
      .meta({ label: 'Prepara assistente', description: 'Load the local assistant model', pageOnly: true })
      .mutation(({ ctx }) => {
        const config = ctx.config.assistant;
        if (!config.enabled) return { loading: false };
        // Not awaited: a failed load only makes the first question slower, and `ask` reports it then.
        void gate(
          0,
          (signal) =>
            ollamaChat(fetcher, {
              model: config.model,
              numCtx: config.numCtx,
              messages: [],
              keepAlive,
              signal,
            }),
          { counted: false, front: true },
        ).catch(() => {
          log.warn({ event: 'assistant.warm.failed' }, 'Assistant model warm-up failed');
        });
        return { loading: true };
      }),
    ask: local
      .meta({ label: 'Chiedi a Hub', description: 'Ask the local assistant', pageOnly: true })
      .input(askInputSchema)
      .output(assistantAnswerSchema)
      .mutation(({ ctx, input, signal: requestSignal }) => runAsk(ctx, input, requestSignal)),
    askStream: local
      .meta({ label: 'Chiedi a Hub (stream)', description: 'Stream the local assistant reply', pageOnly: true })
      .input(askStreamInputSchema)
      .subscription(async function* ({ ctx, input, signal }) {
        sweepExpiredRuns(Date.now());
        const key = `${callerKey(ctx.client)}:${input.requestId}`;
        let run = streamRuns.get(key);
        if (!run) {
          evictIfFull();
          const created: StreamRun = {
            key,
            controller: new AbortController(),
            chunks: [],
            hasError: false,
            finished: false,
            finishedAt: null,
            subscribers: new Set(),
            abortTimer: null,
            expireTimer: null,
          };
          run = created;
          streamRuns.set(key, created);

          const notifyAll = () => {
            for (const subscriber of created.subscribers) subscriber();
          };

          const askInput: z.infer<typeof askInputSchema> = {
            text: input.text,
            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
            ...(input.specialist ? { specialist: input.specialist } : {}),
            ...(input.clarification ? { clarification: input.clarification } : {}),
          };

          void runAsk(ctx, askInput, created.controller.signal, (text) => {
            if (created.controller.signal.aborted || created.finished) return;
            created.chunks.push(text);
            notifyAll();
          }).then(
            (answer) => {
              created.answer = answer;
              created.finished = true;
              created.finishedAt = Date.now();
              if (created.abortTimer !== null) {
                clearTimeout(created.abortTimer);
                created.abortTimer = null;
              }
              created.expireTimer = setTimeout(() => {
                created.expireTimer = null;
                streamRuns.delete(created.key);
              }, runTtlMs);
              created.expireTimer.unref?.();
              notifyAll();
            },
            (error: unknown) => {
              created.error = error;
              created.hasError = true;
              created.finished = true;
              created.finishedAt = Date.now();
              if (created.abortTimer !== null) {
                clearTimeout(created.abortTimer);
                created.abortTimer = null;
              }
              created.expireTimer = setTimeout(() => {
                created.expireTimer = null;
                streamRuns.delete(created.key);
              }, runTtlMs);
              created.expireTimer.unref?.();
              notifyAll();
            },
          );
        } else if (run.abortTimer !== null) {
          clearTimeout(run.abortTimer);
          run.abortTimer = null;
        }

        let wake: (() => void) | null = null;
        const notify = () => {
          const resolve = wake;
          wake = null;
          resolve?.();
        };

        run.subscribers.add(notify);
        signal?.addEventListener('abort', notify, { once: true });

        let cursor = 0;
        try {
          while (true) {
            if (signal?.aborted) return;
            while (cursor < run.chunks.length) {
              const text = run.chunks[cursor];
              cursor += 1;
              if (text !== undefined) yield { type: 'chunk' as const, text };
              if (signal?.aborted) return;
            }
            if (run.finished) {
              if (run.hasError) throw run.error;
              if (run.answer) yield { type: 'done' as const, answer: run.answer };
              return;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        } finally {
          signal?.removeEventListener('abort', notify);
          run.subscribers.delete(notify);
          if (!run.finished && run.subscribers.size === 0 && run.abortTimer === null) {
            const target = run;
            target.abortTimer = setTimeout(() => {
              target.abortTimer = null;
              if (!target.finished && target.subscribers.size === 0) {
                target.controller.abort();
              }
            }, detachGraceMs);
            target.abortTimer.unref?.();
          }
        }
      }),
  });
}
