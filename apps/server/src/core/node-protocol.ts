import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { themeValuesSchema } from './theme-values.ts';
import { assistantAnswerSchema } from './assistant.ts';

export const NODE_PROTOCOL = 6;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_TIMEOUT_MS = 3_000;
/** The receiver closes the whole link on a larger frame, so each sender must refuse it first. */
export const MAX_FRAME_BYTES = 1 << 20;
export const NODE_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

const SKEW_OK_MS = 5_000;
const SKEW_WARN_MS = 30_000;

export type ClockSkew = 'ok' | 'warn' | 'refuse';

/** Classifies clock drift from `|remoteNowMs - localNowMs|` so UI and policies see consistent tiers. */
export function skewFor(remoteNowMs: number, localNowMs = Date.now()): ClockSkew {
  const delta = Math.abs(remoteNowMs - localNowMs);
  if (delta <= SKEW_OK_MS) return 'ok';
  if (delta <= SKEW_WARN_MS) return 'warn';
  return 'refuse';
}

export const forwardedCallerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('owner') }),
  z.strictObject({ kind: z.literal('device'), scope: z.literal('deck') }),
  z.strictObject({ kind: z.literal('agent'), name: z.string().min(1) }),
  // A paired desk the owner allowed to use the PC. The secondary honours it only for `voice.` and `catalog.` paths.
  z.strictObject({ kind: z.literal('pc') }),
]);

export type ForwardedCaller = z.infer<typeof forwardedCallerSchema>;

export const peerModuleSchema = z.strictObject({
  name: z.string().min(1),
  status: z.string().min(1),
});

export type PeerModuleInfo = z.infer<typeof peerModuleSchema>;

export const helloFrameSchema = z.strictObject({
  t: z.literal('hello'),
  nodeId: z.string().regex(NODE_ID_PATTERN),
  protocol: z.number().int(),
  hubVersion: z.string().min(1).max(32),
  buildId: z.string().min(1).max(64),
  nowMs: z.number().finite(),
  role: z.literal('secondary'),
  capabilities: z.array(z.string().min(1).max(32)).max(16),
  modules: z.array(peerModuleSchema),
});

export type HelloFrame = z.infer<typeof helloFrameSchema>;

const resOkFrameSchema = z.strictObject({
  t: z.literal('res'),
  reqId: z.string().min(1),
  ok: z.literal(true),
  data: z.unknown(),
});

const resErrFrameSchema = z.strictObject({
  t: z.literal('res'),
  reqId: z.string().min(1),
  ok: z.literal(false),
  code: z.string().min(1),
  message: z.string(),
});

export const resFrameSchema = z.discriminatedUnion('ok', [resOkFrameSchema, resErrFrameSchema]);

export const subDataFrameSchema = z.strictObject({
  t: z.literal('sub-data'),
  subId: z.string().min(1),
  data: z.unknown(),
});

export const subEndFrameSchema = z.strictObject({
  t: z.literal('sub-end'),
  subId: z.string().min(1),
  code: z.string().min(1).optional(),
  message: z.string().optional(),
});

export const pongFrameSchema = z.strictObject({
  t: z.literal('pong'),
});

export const caelestiaFrameSchema = z.strictObject({
  t: z.literal('caelestia'),
  scheme: themeValuesSchema.nullable(),
});

const llmResOkFrameSchema = z.strictObject({
  t: z.literal('llm-res'),
  reqId: z.string().min(1),
  ok: z.literal(true),
  status: z.number().int().min(100).max(599),
  contentType: z.string().max(200).optional(),
  body: z.string(),
});

const llmResErrFrameSchema = z.strictObject({
  t: z.literal('llm-res'),
  reqId: z.string().min(1),
  ok: z.literal(false),
  code: z.string().min(1),
  message: z.string().max(300),
});

export const llmResFrameSchema = z.discriminatedUnion('ok', [llmResOkFrameSchema, llmResErrFrameSchema]);

export type LlmResFrame = z.infer<typeof llmResFrameSchema>;

export const llmChunkFrameSchema = z.strictObject({
  t: z.literal('llm-chunk'),
  reqId: z.string().min(1),
  chunk: z.string(),
});

export type LlmChunkFrame = z.infer<typeof llmChunkFrameSchema>;

export const cancelFrameSchema = z.strictObject({
  t: z.literal('cancel'),
  reqId: z.string().min(1),
});

export const assistantAskFrameSchema = z.strictObject({
  t: z.literal('assistant-ask'),
  reqId: z.string().min(1),
  text: z.string().trim().min(1).max(300),
});

export type AssistantAskFrame = z.infer<typeof assistantAskFrameSchema>;

export const reportFrameSchema = z.strictObject({
  t: z.literal('report'),
  action: z.string().min(1),
  input: z.unknown().optional(),
});

export type ReportFrame = z.infer<typeof reportFrameSchema>;

export const secondaryFrameSchema = z.discriminatedUnion('t', [
  helloFrameSchema,
  resFrameSchema,
  subDataFrameSchema,
  subEndFrameSchema,
  pongFrameSchema,
  caelestiaFrameSchema,
  llmChunkFrameSchema,
  llmResFrameSchema,
  assistantAskFrameSchema,
  reportFrameSchema,
  cancelFrameSchema,
]);

export type SecondaryFrame = z.infer<typeof secondaryFrameSchema>;

export const llmFetchFrameSchema = z.strictObject({
  t: z.literal('llm-fetch'),
  reqId: z.string().min(1),
  url: z.string().min(1),
  method: z.enum(['GET', 'POST']),
  contentType: z.string().max(200).optional(),
  body: z.string().optional(),
});

export type LlmFetchFrame = z.infer<typeof llmFetchFrameSchema>;

const assistantResOkFrameSchema = z.strictObject({
  t: z.literal('assistant-res'),
  reqId: z.string().min(1),
  ok: z.literal(true),
  answer: assistantAnswerSchema,
});

const assistantResErrFrameSchema = z.strictObject({
  t: z.literal('assistant-res'),
  reqId: z.string().min(1),
  ok: z.literal(false),
  code: z.string().min(1),
  message: z.string().max(300),
});

export const assistantResFrameSchema = z.discriminatedUnion('ok', [
  assistantResOkFrameSchema,
  assistantResErrFrameSchema,
]);

export type AssistantResFrame = z.infer<typeof assistantResFrameSchema>;

export const primaryFrameSchema = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('req'),
    reqId: z.string().min(1),
    path: z.string().min(1),
    kind: z.enum(['query', 'mutation']),
    input: z.unknown(),
    caller: forwardedCallerSchema,
    timeoutMs: z.number().int().positive(),
  }),
  cancelFrameSchema,
  z.strictObject({
    t: z.literal('sub-start'),
    subId: z.string().min(1),
    path: z.string().min(1),
    caller: forwardedCallerSchema.optional(),
  }),
  z.strictObject({
    t: z.literal('sub-stop'),
    subId: z.string().min(1),
  }),
  z.strictObject({
    t: z.literal('ping'),
  }),
  z.strictObject({
    t: z.literal('notify'),
    title: z.string().min(1).max(120),
    body: z.string().max(300),
    sound: z.boolean(),
  }),
  llmFetchFrameSchema,
  assistantResFrameSchema,
]);

export type PrimaryFrame = z.infer<typeof primaryFrameSchema>;
export type DesktopNotification = { title: string; body: string; sound: boolean };

const TRPC_CODES: Record<string, TRPCError['code']> = {
  PARSE_ERROR: 'PARSE_ERROR',
  BAD_REQUEST: 'BAD_REQUEST',
  INTERNAL_SERVER_ERROR: 'INTERNAL_SERVER_ERROR',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  BAD_GATEWAY: 'BAD_GATEWAY',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  GATEWAY_TIMEOUT: 'GATEWAY_TIMEOUT',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_SUPPORTED: 'METHOD_NOT_SUPPORTED',
  TIMEOUT: 'TIMEOUT',
  CONFLICT: 'CONFLICT',
  PRECONDITION_FAILED: 'PRECONDITION_FAILED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  UNPROCESSABLE_CONTENT: 'UNPROCESSABLE_CONTENT',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
  CLIENT_CLOSED_REQUEST: 'CLIENT_CLOSED_REQUEST',
};

/** Maps a wire error code string to a known `TRPCError` code, defaulting to `INTERNAL_SERVER_ERROR`. */
export function toTrpcErrorCode(code: string): TRPCError['code'] {
  return (Object.hasOwn(TRPC_CODES, code) ? TRPC_CODES[code] : undefined) ?? 'INTERNAL_SERVER_ERROR';
}

function rawToUtf8(raw: unknown): string | null {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw) && raw.every((part) => Buffer.isBuffer(part))) {
    return Buffer.concat(raw).toString('utf8');
  }
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  return null;
}

function parseFrame<T>(raw: unknown, schema: z.ZodType<T>): T | null {
  const text = rawToUtf8(raw);
  if (text === null) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

/** Parses an inbound frame from a secondary node; returns `null` when malformed or unrecognized. */
export function parseSecondaryFrame(raw: unknown): SecondaryFrame | null {
  return parseFrame(raw, secondaryFrameSchema);
}

/** Parses an inbound frame from the primary node; returns `null` when malformed or unrecognized. */
export function parsePrimaryFrame(raw: unknown): PrimaryFrame | null {
  return parseFrame(raw, primaryFrameSchema);
}
