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

// The OpenAI-compatible engine on loopback 8080 (llama.cpp since plan 216, Strata before); `strata:` stays valid for old configs.
const localPrefixes = ['local:', 'strata:'] as const;

/** The model name for the local OpenAI-compatible engine, or undefined when the id is not one of its prefixes. */
export function localModelName(model: string): string | undefined {
  const prefix = localPrefixes.find((p) => model.startsWith(p));
  return prefix === undefined ? undefined : model.slice(prefix.length);
}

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
  /** `none` lets a provider see past tool calls without calling again (Groq refuses tool history with no tools listed); `required` forces a tool call. */
  toolChoice?: 'none' | 'required';
  numCtx: number;
  signal?: AbortSignal;
  format?: object;
  temperature?: number;
  keepAlive?: string;
  /** Local engine only: how much the model reasons before answering; unset is `none` (plan 216 decision 5). */
  reasoningEffort?: 'none' | 'low' | 'high';
};

type OpenAiEndpoint = { url: string; apiKey?: string; reasoningEffort: string };

/** The OpenAI-compatible chat call, shared by Strata (loopback) and the cloud provider. */
async function openAiChat(fetcher: typeof fetch, input: ChatInput, endpoint: OpenAiEndpoint) {
  try {
    const response = await fetcher(endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(endpoint.apiKey && { authorization: `Bearer ${endpoint.apiKey}` }),
      },
      signal: input.signal,
      body: JSON.stringify({
        model: input.model,
        messages: toOpenAiMessages(input.messages),
        ...(input.tools && { tools: input.tools }),
        ...(input.toolChoice && { tool_choice: input.toolChoice }),
        stream: false,
        temperature: input.temperature ?? 0,
        reasoning_effort: endpoint.reasoningEffort,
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

async function strataChat(fetcher: typeof fetch, input: ChatInput) {
  if (input.messages.length === 0) {
    try {
      const response = await fetcher(strataModelsUrl, { signal: input.signal });
      if (!response.ok) throw new OllamaError(response.status);
      return { text: '', calls: [], promptEvalCount: 0 };
    } catch (error) {
      if (error instanceof OllamaError || error instanceof TRPCError) throw error;
      throw new OllamaError();
    }
  }
  return openAiChat(fetcher, input, { url: strataUrl, reasoningEffort: input.reasoningEffort ?? 'none' });
}

/** One chat call to the cloud provider's base URL (OpenAI-compatible); Groq's gpt-oss refuses `none`, so it reasons at `low`. */
export function cloudChat(fetcher: typeof fetch, input: ChatInput, cloud: { url: string; apiKey: string }) {
  return openAiChat(fetcher, input, {
    url: `${cloud.url.replace(/\/+$/, '')}/chat/completions`,
    apiKey: cloud.apiKey,
    reasoningEffort: 'low',
  });
}

export async function ollamaChat(fetcher: typeof fetch, input: ChatInput) {
  const local = localModelName(input.model);
  if (local !== undefined) return strataChat(fetcher, { ...input, model: local });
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

type ChatStreamInput = ChatInput & {
  onChunk?: (chunk: string) => void;
};

type ChatResult = {
  text: string;
  calls: Array<{ function: { name: string; arguments: Record<string, unknown> } }>;
  promptEvalCount?: number;
};

const ollamaStreamChunkSchema = z.object({
  message: z
    .object({
      content: z.string().default(''),
    })
    .optional(),
  done: z.boolean().optional(),
  prompt_eval_count: z.number().optional(),
});

const strataStreamChunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullable().optional(),
          })
          .optional(),
      }),
    )
    .default([]),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
    })
    .optional(),
  timings: z
    .object({
      prompt_n: z.number().optional(),
    })
    .optional(),
});

async function readTextLines(body: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const rawLine = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        onLine(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine);
        newlineIndex = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      onLine(buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function strataChatStream(fetcher: typeof fetch, input: ChatStreamInput): Promise<ChatResult> {
  if (input.messages.length === 0) {
    return strataChat(fetcher, input);
  }
  try {
    const response = await fetcher(strataUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: input.signal,
      body: JSON.stringify({
        model: input.model,
        messages: toOpenAiMessages(input.messages),
        ...(input.tools && { tools: input.tools }),
        stream: true,
        stream_options: { include_usage: true },
        temperature: input.temperature ?? 0,
        reasoning_effort: input.reasoningEffort ?? 'none',
        ...(input.format && {
          response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema: input.format } },
        }),
      }),
    });
    if (!response.ok) throw new OllamaError(response.status);
    if (!response.body) throw new OllamaError(response.status);
    let text = '';
    let promptEvalCount: number | undefined;
    let streamDone = false;
    await readTextLines(response.body, (line) => {
      if (streamDone) return;
      if (line.length === 0 || line.startsWith(':') || !line.startsWith('data:')) return;
      const payload = line.slice('data:'.length).trimStart();
      if (payload === '[DONE]') {
        streamDone = true;
        return;
      }
      const parsed = strataStreamChunkSchema.parse(JSON.parse(payload));
      const piece = parsed.choices[0]?.delta?.content ?? '';
      if (piece.length > 0) {
        text += piece;
        input.onChunk?.(piece);
      }
      const count = parsed.usage?.prompt_tokens ?? parsed.timings?.prompt_n;
      if (count !== undefined) promptEvalCount = count;
    });
    return { text, calls: [], promptEvalCount };
  } catch (error) {
    if (error instanceof OllamaError || error instanceof TRPCError) throw error;
    throw new OllamaError();
  }
}

/** Streams text chunks from Ollama NDJSON or Strata SSE while preserving error masking. */
export async function ollamaChatStream(fetcher: typeof fetch, input: ChatStreamInput): Promise<ChatResult> {
  const local = localModelName(input.model);
  if (local !== undefined) return strataChatStream(fetcher, { ...input, model: local });
  try {
    const response = await fetcher(ollamaUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: input.signal,
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        ...(input.tools && { tools: input.tools }),
        stream: true,
        think: false,
        ...(input.keepAlive && { keep_alive: input.keepAlive }),
        ...(input.format && { format: input.format }),
        options: { num_ctx: input.numCtx, temperature: input.temperature ?? 0 },
      }),
    });
    if (!response.ok) throw new OllamaError(response.status);
    if (!response.body) throw new OllamaError(response.status);
    let text = '';
    let promptEvalCount: number | undefined;
    await readTextLines(response.body, (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const parsed = ollamaStreamChunkSchema.parse(JSON.parse(trimmed));
      const piece = parsed.message?.content ?? '';
      if (piece.length > 0) {
        text += piece;
        input.onChunk?.(piece);
      }
      if (parsed.prompt_eval_count !== undefined) {
        promptEvalCount = parsed.prompt_eval_count;
      }
    });
    return { text, calls: [], promptEvalCount };
  } catch (error) {
    if (error instanceof OllamaError || error instanceof TRPCError) throw error;
    throw new OllamaError();
  }
}
