import { z } from 'zod';
import { themeValuesSchema } from '../modules/theme/values.ts';

export const NODE_PROTOCOL = 2;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_TIMEOUT_MS = 3_000;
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

export const secondaryFrameSchema = z.discriminatedUnion('t', [
  helloFrameSchema,
  resFrameSchema,
  subDataFrameSchema,
  subEndFrameSchema,
  pongFrameSchema,
  caelestiaFrameSchema,
]);

export type SecondaryFrame = z.infer<typeof secondaryFrameSchema>;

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
  z.strictObject({
    t: z.literal('cancel'),
    reqId: z.string().min(1),
  }),
  z.strictObject({
    t: z.literal('sub-start'),
    subId: z.string().min(1),
    path: z.string().min(1),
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
]);

export type PrimaryFrame = z.infer<typeof primaryFrameSchema>;
export type DesktopNotification = { title: string; body: string; sound: boolean };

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
