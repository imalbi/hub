import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { CloudReasoning } from './config-schema.ts';

export class LlmHttpError extends Error {
  readonly status: number | undefined;
  readonly detail: string | undefined;
  constructor(status?: number, detail?: string) {
    super('LLM request failed');
    this.name = 'LlmHttpError';
    this.status = status;
    this.detail = detail;
  }
}

const errorBodySchema = z.union([
  z.object({ error: z.object({ message: z.string() }) }),
  z.object({ error: z.string() }),
  z.object({ message: z.string() }),
  z.object({ detail: z.string() }),
]);

async function readErrorDetail(response: Response, apiKey?: string): Promise<string | undefined> {
  return errorDetail(await response.text().catch(() => ''), apiKey);
}

function errorDetail(raw: string, apiKey?: string): string | undefined {
  if (!raw) return undefined;
  let text = raw;
  try {
    const parsed = errorBodySchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      if ('error' in parsed.data) {
        text = typeof parsed.data.error === 'string' ? parsed.data.error : parsed.data.error.message;
      } else if ('message' in parsed.data) {
        text = parsed.data.message;
      } else {
        text = parsed.data.detail;
      }
    }
  } catch {
    // Non-JSON error bodies fall back to raw text.
  }
  let normalized = text.replace(/\s+/g, ' ').trim();
  if (apiKey) normalized = normalized.replaceAll(apiKey, '[redacted]');
  const clipped = normalized.slice(0, 200).trim();
  return clipped || undefined;
}

export const localUrl = 'http://127.0.0.1:8080/v1/chat/completions';
export const localModelsUrl = 'http://127.0.0.1:8080/v1/models';

// The OpenAI-compatible engine on loopback 8080 (llama.cpp since plan 216).
const localPrefix = 'local:';

/** Strips `local:` when present and keeps a bare model id unchanged. */
export function localModelName(model: string): string {
  return model.startsWith(localPrefix) ? model.slice(localPrefix.length) : model;
}

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high';

export type LlmTool = { type: string; function: { name: string; description: string; parameters: object } };
export type LlmToolCall = { function: { name: string; arguments: Record<string, unknown> } };
export type LlmMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: LlmToolCall[] }
  | { role: 'tool'; tool_name?: string; content: string };

const toolArgsRecordSchema = z.record(z.string(), z.unknown());
const openAiResponseSchema = z.object({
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
  timings: z.object({ prompt_n: z.number().optional() }).optional(),
});

function parseToolArgs(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof raw !== 'string') return raw;
  if (raw === '') return {};
  return toolArgsRecordSchema.parse(JSON.parse(raw));
}

function toOpenAiMessages(messages: LlmMessage[]) {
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

export type ChatInput = {
  model: string;
  messages: LlmMessage[];
  tools?: LlmTool[];
  /** `none` lets a provider see past tool calls without calling again (Groq refuses tool history with no tools listed); `required` forces a tool call. */
  toolChoice?: 'none' | 'required';
  numCtx: number;
  signal?: AbortSignal;
  format?: object;
  temperature?: number;
  /** Stops a reply that repeats itself: the local engine has no limit of its own. Sent to the local engine only. */
  maxTokens?: number;
  /** How much the model reasons before answering; local defaults to `none`, cloud defaults to `low`. */
  reasoningEffort?: ReasoningEffort;
  /** Called at each data line of a cloud reply, so the caller can tell a slow model from a silent one; comments do not count. */
  onData?: () => void;
};

type OpenAiEndpoint = {
  url: string;
  apiKey?: string;
  reasoningEffort?: ReasoningEffort;
  captureErrorDetail?: boolean;
};

function cloudReasoningEffort(
  cloud: { reasoning?: CloudReasoning },
  fallback?: ReasoningEffort,
): ReasoningEffort | undefined {
  if (cloud.reasoning === undefined) return fallback ?? 'low';
  return cloud.reasoning === 'default' ? undefined : cloud.reasoning;
}

/** OpenAI-compatible chat call shared by the loopback engine and the cloud provider. */
async function openAiChat(fetcher: typeof fetch, input: ChatInput, endpoint: OpenAiEndpoint): Promise<ChatResult> {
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
        ...(input.maxTokens !== undefined && !endpoint.apiKey && { max_tokens: input.maxTokens }),
        ...(endpoint.reasoningEffort !== undefined && { reasoning_effort: endpoint.reasoningEffort }),
        ...(input.format && {
          response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema: input.format } },
        }),
      }),
    });
    if (!response.ok) {
      const detail = endpoint.captureErrorDetail ? await readErrorDetail(response, endpoint.apiKey) : undefined;
      throw new LlmHttpError(response.status, detail);
    }
    const parsed = openAiResponseSchema.parse(parseReply(await response.text(), response.status, endpoint));
    const choice = parsed.choices[0];
    return {
      text: choice?.message.content ?? '',
      calls: (choice?.message.tool_calls ?? []).map((call) => ({
        function: { name: call.function.name, arguments: parseToolArgs(call.function.arguments) },
      })),
      promptEvalCount: parsed.usage?.prompt_tokens,
    };
  } catch (error) {
    if (error instanceof LlmHttpError || error instanceof TRPCError) throw error;
    throw new LlmHttpError();
  }
}

/** One chat call to the local OpenAI-compatible engine on loopback 8080. */
export async function localChat(fetcher: typeof fetch, input: ChatInput): Promise<ChatResult> {
  if (input.messages.length === 0) {
    try {
      const response = await fetcher(localModelsUrl, { signal: input.signal });
      if (!response.ok) throw new LlmHttpError(response.status);
      return { text: '', calls: [], promptEvalCount: 0 };
    } catch (error) {
      if (error instanceof LlmHttpError || error instanceof TRPCError) throw error;
      throw new LlmHttpError();
    }
  }
  return openAiChat(
    fetcher,
    { ...input, model: localModelName(input.model) },
    { url: localUrl, reasoningEffort: input.reasoningEffort ?? 'none' },
  );
}

/** One chat call to the cloud provider's base URL (OpenAI-compatible); with `onData` the reply travels as a stream. */
export function cloudChat(
  fetcher: typeof fetch,
  input: ChatInput,
  cloud: { url: string; apiKey: string; reasoning?: CloudReasoning },
): Promise<ChatResult> {
  return (input.onData ? openAiChatStream : openAiChat)(fetcher, input, {
    url: `${cloud.url.replace(/\/+$/, '')}/chat/completions`,
    apiKey: cloud.apiKey,
    reasoningEffort: cloudReasoningEffort(cloud, input.reasoningEffort),
    captureErrorDetail: true,
  });
}

export type ChatStreamInput = ChatInput & {
  onChunk?: (chunk: string) => void;
};

export type ChatResult = {
  text: string;
  calls: Array<{ function: { name: string; arguments: Record<string, unknown> } }>;
  promptEvalCount?: number;
};

const openAiStreamChunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullable().optional(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number().optional(),
                  id: z.string().nullable().optional(),
                  function: z
                    .object({ name: z.string().nullable().optional(), arguments: z.string().nullable().optional() })
                    .optional(),
                }),
              )
              .nullable()
              .optional(),
          })
          .optional(),
        finish_reason: z.string().nullable().optional(),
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

type ToolCallPart = { index: number; id?: string; name: string; arguments: string };
type ToolCallPiece = {
  index?: number;
  id?: string | null;
  function?: { name?: string | null; arguments?: string | null };
};

/** Adds a streamed piece to its call. Some providers repeat an index with another id: that is a new call. */
function addToolCallPiece(parts: ToolCallPart[], piece: ToolCallPiece) {
  const index = piece.index ?? 0;
  let part = parts.findLast((entry) => entry.index === index);
  if (!part || (piece.id && part.id && piece.id !== part.id)) {
    part = { index, name: '', arguments: '' };
    parts.push(part);
  }
  if (piece.id) part.id = piece.id;
  if (piece.function?.name) part.name = piece.function.name;
  part.arguments += piece.function?.arguments ?? '';
}

const errorReplySchema = z.object({ error: z.unknown() });

/** Parses a reply from an HTTP 200 answer: a provider can report a failure inside it, which must not read as empty. */
function parseReply(raw: string, status: number, endpoint: OpenAiEndpoint): unknown {
  const body: unknown = JSON.parse(raw);
  const reply = errorReplySchema.safeParse(body);
  if (reply.success && reply.data.error !== undefined && reply.data.error !== null) {
    throw new LlmHttpError(status, endpoint.captureErrorDetail ? errorDetail(raw, endpoint.apiKey) : undefined);
  }
  return body;
}

/** Reads lines until the body ends or `onLine` returns false. */
async function readTextLines(body: ReadableStream<Uint8Array>, onLine: (line: string) => boolean): Promise<void> {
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
        if (!onLine(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine)) {
          // Not awaited: a provider that holds the connection open must not hold the answer.
          void reader.cancel().catch(() => undefined);
          return;
        }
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

async function openAiChatStream(
  fetcher: typeof fetch,
  input: ChatStreamInput,
  endpoint: OpenAiEndpoint,
): Promise<ChatResult> {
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
        stream: true,
        stream_options: { include_usage: true },
        temperature: input.temperature ?? 0,
        ...(input.maxTokens !== undefined && !endpoint.apiKey && { max_tokens: input.maxTokens }),
        ...(endpoint.reasoningEffort !== undefined && { reasoning_effort: endpoint.reasoningEffort }),
        ...(input.format && {
          response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema: input.format } },
        }),
      }),
    });
    if (!response.ok) {
      const detail = endpoint.captureErrorDetail ? await readErrorDetail(response, endpoint.apiKey) : undefined;
      throw new LlmHttpError(response.status, detail);
    }
    if (response.headers.get('content-type')?.includes('application/json')) {
      const parsed = openAiResponseSchema.parse(parseReply(await response.text(), response.status, endpoint));
      const message = parsed.choices[0]?.message;
      const text = message?.content ?? '';
      if (text.length > 0) input.onChunk?.(text);
      return {
        text,
        calls: (message?.tool_calls ?? []).map((call) => ({
          function: { name: call.function.name, arguments: parseToolArgs(call.function.arguments) },
        })),
        promptEvalCount: parsed.usage?.prompt_tokens ?? parsed.timings?.prompt_n,
      };
    }
    if (!response.body) throw new LlmHttpError(response.status);
    let text = '';
    let calls: ChatResult['calls'] = [];
    let promptEvalCount: number | undefined;
    let finished = false;
    let streamDone = false;
    let sawSse = false;
    const parts: ToolCallPart[] = [];
    await readTextLines(response.body, (line) => {
      if (streamDone || line.length === 0 || line.startsWith(':')) return true;
      if (line.startsWith('data:')) {
        sawSse = true;
        input.onData?.();
        const payload = line.slice('data:'.length).trimStart();
        if (payload === '[DONE]') {
          finished = true;
          streamDone = true;
          // Only a caller that counts the silence stops here; for the others the body ends by itself, with no cancel sent.
          return !input.onData;
        }
        const parsed = openAiStreamChunkSchema.parse(parseReply(payload, response.status, endpoint));
        const choice = parsed.choices[0];
        if (choice?.finish_reason) finished = true;
        for (const callPiece of choice?.delta?.tool_calls ?? []) addToolCallPiece(parts, callPiece);
        const piece = choice?.delta?.content ?? '';
        if (piece.length > 0) {
          text += piece;
          input.onChunk?.(piece);
        }
        const count = parsed.usage?.prompt_tokens ?? parsed.timings?.prompt_n;
        if (count !== undefined) promptEvalCount = count;
        return true;
      }
      // Remote WebSocket proxy strips content-type: allow a single non-SSE OpenAI JSON response.
      if (!sawSse && line.trimStart().startsWith('{')) {
        const parsed = openAiResponseSchema.parse(parseReply(line, response.status, endpoint));
        const message = parsed.choices[0]?.message;
        const piece = message?.content ?? '';
        if (piece.length > 0) {
          text += piece;
          input.onChunk?.(piece);
        }
        calls = (message?.tool_calls ?? []).map((call) => ({
          function: { name: call.function.name, arguments: parseToolArgs(call.function.arguments) },
        }));
        const count = parsed.usage?.prompt_tokens ?? parsed.timings?.prompt_n;
        if (count !== undefined) promptEvalCount = count;
        finished = true;
      }
      return true;
    });
    // A cut stream may miss an action or half of one; cut text is fine only for a caller that already showed it.
    if (!finished && (parts.length > 0 || input.onData)) throw new LlmHttpError(response.status);
    if (parts.length > 0)
      calls = parts.map((part) => ({ function: { name: part.name, arguments: parseToolArgs(part.arguments) } }));
    return { text, calls, promptEvalCount };
  } catch (error) {
    if (error instanceof LlmHttpError || error instanceof TRPCError) throw error;
    throw new LlmHttpError();
  }
}

/** Streams SSE text chunks from the local OpenAI-compatible engine while preserving error masking. */
export function localChatStream(fetcher: typeof fetch, input: ChatStreamInput): Promise<ChatResult> {
  if (input.messages.length === 0) {
    return localChat(fetcher, input);
  }
  return openAiChatStream(
    fetcher,
    { ...input, model: localModelName(input.model) },
    { url: localUrl, reasoningEffort: input.reasoningEffort ?? 'none' },
  );
}

/** Streams SSE text chunks from the cloud OpenAI-compatible provider while preserving error masking. */
export function cloudChatStream(
  fetcher: typeof fetch,
  input: ChatStreamInput,
  cloud: { url: string; apiKey: string; reasoning?: CloudReasoning },
): Promise<ChatResult> {
  return openAiChatStream(fetcher, input, {
    url: `${cloud.url.replace(/\/+$/, '')}/chat/completions`,
    apiKey: cloud.apiKey,
    reasoningEffort: cloudReasoningEffort(cloud, input.reasoningEffort),
    captureErrorDetail: true,
  });
}
