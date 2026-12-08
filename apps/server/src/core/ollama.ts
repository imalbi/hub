import { TRPCError } from '@trpc/server';
import { z } from 'zod';

export class OllamaError extends Error {
  readonly status: number | undefined;
  constructor(status?: number) {
    super('Ollama request failed');
    this.status = status;
  }
}

export const ollamaUrl = 'http://127.0.0.1:11434/api/chat';
export const ollamaSystemOneUrl = 'http://127.0.0.1:11434/v1/systemone';
export const strataUrl = 'http://127.0.0.1:8080/v1/chat/completions';
export const strataModelsUrl = 'http://127.0.0.1:8080/v1/models';

const questionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('choice'),
    instructions: z.string(),
    criteria: z.record(z.string(), z.string().nullable()),
  }),
  z.strictObject({
    type: z.literal('noul'),
    instructions: z.string(),
    criteria: z.strictObject({ false: z.string().optional(), true: z.string().optional() }).optional(),
  }),
  z.strictObject({ type: z.literal('score'), instructions: z.string(), criteria: z.array(z.string()).min(2).max(10) }),
]);
const probabilitySchema = z.number().min(0).max(1);
const systemOneResponseSchema = z.strictObject({
  model: z.string(),
  answers: z.record(
    z.string(),
    z.discriminatedUnion('type', [
      z.strictObject({
        type: z.literal('choice'),
        choice: z.string(),
        probabilities: z.record(z.string(), probabilitySchema),
        confidence: probabilitySchema,
      }),
      z.strictObject({ type: z.literal('noul'), noul: probabilitySchema }),
      z.strictObject({
        type: z.literal('score'),
        score: z.number().min(0).max(9),
        legend: z.record(z.string(), z.string()),
        probabilities: z.record(z.string(), probabilitySchema),
        confidence: probabilitySchema,
      }),
    ]),
  ),
  usage: z.strictObject({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
  }),
});

export async function ollamaSystemOne(
  fetcher: typeof fetch,
  input: {
    model: string;
    state: string | Record<string, unknown> | unknown[];
    questions: Record<string, z.infer<typeof questionSchema>>;
    signal?: AbortSignal;
  },
) {
  try {
    const questions = z.record(z.string(), questionSchema).parse(input.questions);
    const response = await fetcher(ollamaSystemOneUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: input.signal,
      body: JSON.stringify({ model: input.model, state: input.state, questions }),
    });
    if (!response.ok) throw new OllamaError(response.status);
    const parsed = systemOneResponseSchema.parse(await response.json());
    if (Object.keys(parsed.answers).length !== Object.keys(questions).length) throw new OllamaError();
    for (const [key, question] of Object.entries(questions)) {
      const answer = parsed.answers[key];
      if (!answer || answer.type !== question.type) throw new OllamaError();
      if (question.type === 'choice' && answer.type === 'choice' && !Object.hasOwn(question.criteria, answer.choice))
        throw new OllamaError();
      if (question.type === 'score' && answer.type === 'score' && answer.score > question.criteria.length - 1)
        throw new OllamaError();
    }
    return parsed;
  } catch (error) {
    if (error instanceof OllamaError || error instanceof TRPCError) throw error;
    throw new OllamaError();
  }
}

const strataPrefix = 'strata:';

type Tool = { type: string; function: { name: string; description: string; parameters: object } };
type ToolCall = { function: { name: string; arguments: Record<string, unknown> } };
type Message =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_name?: string; content: string };
const responseSchema = z.object({
  message: z.object({
    content: z.string().default(''),
    tool_calls: z
      .array(z.object({ function: z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }) }))
      .default([]),
  }),
  prompt_eval_count: z.number().optional(),
});

const toolArgsRecordSchema = z.record(z.string(), z.unknown());
const strataResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
          tool_calls: z
            .array(
              z.object({
                function: z.object({
                  name: z.string(),
                  arguments: z.union([z.string(), toolArgsRecordSchema]),
                }),
              }),
            )
            .nullable()
            .optional(),
        }),
      }),
    )
    .min(1),
  usage: z.object({ prompt_tokens: z.number().optional() }).optional(),
});

function parseToolArgs(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof raw !== 'string') return raw;
  if (raw === '') return {};
  return toolArgsRecordSchema.parse(JSON.parse(raw));
}

function toOpenAiMessages(messages: Message[]) {
  const pendingCallIds = new Map<string, string[]>();
  let callSeq = 0;
  return messages.map((msg) => {
    if (msg.role === 'assistant') {
      if (!msg.tool_calls?.length) return { role: 'assistant' as const, content: msg.content };
      return {
        role: 'assistant' as const,
        content: msg.content,
        tool_calls: msg.tool_calls.map((call) => {
          const id = `call_${callSeq++}`;
          const queue = pendingCallIds.get(call.function.name) ?? [];
          queue.push(id);
          pendingCallIds.set(call.function.name, queue);
          return {
            id,
            type: 'function' as const,
            function: { name: call.function.name, arguments: JSON.stringify(call.function.arguments) },
          };
        }),
      };
    }
    if (msg.role === 'tool') {
      const toolCallId = pendingCallIds.get(msg.tool_name ?? '')?.shift() ?? 'call_0';
      return { role: 'tool' as const, tool_call_id: toolCallId, content: msg.content };
    }
    return { role: msg.role, content: msg.content };
  });
}

type ChatInput = {
  model: string;
  messages: Message[];
  tools?: Tool[];
  numCtx: number;
  signal?: AbortSignal;
  format?: object;
  temperature?: number;
  keepAlive?: string;
};

async function strataChat(fetcher: typeof fetch, input: ChatInput) {
  try {
    if (input.messages.length === 0) {
      const response = await fetcher(strataModelsUrl, { signal: input.signal });
      if (!response.ok) throw new OllamaError(response.status);
      return { text: '', calls: [], promptEvalCount: 0 };
    }
    const response = await fetcher(strataUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: input.signal,
      body: JSON.stringify({
        model: input.model,
        messages: toOpenAiMessages(input.messages),
        ...(input.tools && { tools: input.tools }),
        stream: false,
        temperature: input.temperature ?? 0,
        reasoning_effort: 'none',
        ...(input.format && {
          response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema: input.format } },
        }),
      }),
    });
    if (!response.ok) throw new OllamaError(response.status);
    const parsed = strataResponseSchema.parse(await response.json());
    const choice = parsed.choices[0];
    return {
      text: choice?.message.content ?? '',
      calls: (choice?.message.tool_calls ?? []).map((call) => ({
        function: { name: call.function.name, arguments: parseToolArgs(call.function.arguments) },
      })),
      promptEvalCount: parsed.usage?.prompt_tokens,
    };
  } catch (error) {
    if (error instanceof OllamaError || error instanceof TRPCError) throw error;
    throw new OllamaError();
  }
}

export async function ollamaChat(fetcher: typeof fetch, input: ChatInput) {
  if (input.model.startsWith(strataPrefix)) {
    return strataChat(fetcher, { ...input, model: input.model.slice(strataPrefix.length) });
  }
  try {
    const response = await fetcher(ollamaUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: input.signal,
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        ...(input.tools && { tools: input.tools }),
        stream: false,
        think: false,
        ...(input.keepAlive && { keep_alive: input.keepAlive }),
        ...(input.format && { format: input.format }),
        options: { num_ctx: input.numCtx, temperature: input.temperature ?? 0 },
      }),
    });
    if (!response.ok) throw new OllamaError(response.status);
    const parsed = responseSchema.parse(await response.json());
    return {
      text: parsed.message.content,
      calls: parsed.message.tool_calls,
      promptEvalCount: parsed.prompt_eval_count,
    };
  } catch (error) {
    if (error instanceof OllamaError || error instanceof TRPCError) throw error;
    throw new OllamaError();
  }
}
