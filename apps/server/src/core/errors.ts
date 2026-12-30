import { TRPCError } from '@trpc/server';

export type ErrorReason = 'peer_offline' | 'primary_offline' | 'invalid_git_url';

const PEER_OFFLINE_MESSAGE = 'Peer node offline';
const INVALID_GIT_URL_MESSAGE = 'Invalid Git repository URL';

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

/** One field a save refused, with its path inside the form. `module` only where a save covers several. */
export type FieldIssue = {
  module?: string;
  path: string[];
  message: string;
  /** Optional Zod issue details so the UI can render Italian text while keeping `message` for agents. */
  code?: string;
  origin?: string;
  minimum?: number;
  maximum?: number;
  inclusive?: boolean;
  format?: string;
  expected?: string;
};

const issuesByError = new WeakMap<TRPCError, FieldIssue[]>();

/** A save refused by its own fields: 422, and the page finds in `data.issues` which ones. */
export function invalidFields(issues: FieldIssue[]): TRPCError {
  const message = issues.map(({ path, message }) => (path.length > 0 ? `${path.join('.')}: ${message}` : message));
  const error = new TRPCError({ code: 'UNPROCESSABLE_CONTENT', message: message.join('\n') });
  issuesByError.set(error, issues);
  return error;
}

/** The fields set by `invalidFields`, or `null` on any other error. */
export function errorIssues(error: unknown): FieldIssue[] | null {
  return error instanceof TRPCError ? (issuesByError.get(error) ?? null) : null;
}

const reasons = new WeakMap<TRPCError, ErrorReason>();

function withReason(error: TRPCError, reason: ErrorReason): TRPCError {
  reasons.set(error, reason);
  return error;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * Whether an answer about to leave as 200 says inside that the call failed: `certain` for `ok: false`, `likely` for a
 * mutation with an error or a failed state in it. A query may report that something else is in error (a voice state).
 */
export function hiddenFailure(data: unknown, type: 'query' | 'mutation' | 'subscription'): 'certain' | 'likely' | null {
  if (!isRecord(data)) return null;
  if (data.ok === false || data.success === false) return 'certain';
  const likely = Boolean(data.error) || data.status === 'failed' || data.state === 'failed';
  return type === 'mutation' && likely ? 'likely' : null;
}

/** Builds the typed `PRECONDITION_FAILED` error when the peer node is offline. */
export function peerOffline(cause?: unknown): TRPCError {
  const error =
    cause !== undefined
      ? new TRPCError({ code: 'PRECONDITION_FAILED', message: PEER_OFFLINE_MESSAGE, cause })
      : new TRPCError({ code: 'PRECONDITION_FAILED', message: PEER_OFFLINE_MESSAGE });
  return withReason(error, 'peer_offline');
}

/** The desktop bar asked a secondary Hub whose primary is not connected: nothing was sent, so nothing can have run. */
export function primaryOffline(): TRPCError {
  return withReason(new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Primary node offline' }), 'primary_offline');
}

/** Builds the typed `BAD_REQUEST` error for a rejected Git repository URL. */
export function invalidGitUrl(): TRPCError {
  return withReason(new TRPCError({ code: 'BAD_REQUEST', message: INVALID_GIT_URL_MESSAGE }), 'invalid_git_url');
}

/** Returns the reason set by a builder on this error, or `null`. */
export function errorReason(error: unknown): ErrorReason | null {
  return error instanceof TRPCError ? (reasons.get(error) ?? null) : null;
}

/** True when the error was built as `peer_offline`. */
export function isPeerOffline(error: unknown): error is TRPCError {
  return errorReason(error) === 'peer_offline';
}

/** Rebuilds a `TRPCError` from a wire code and message, recovering known reasons from both together. */
export function receivedError(code: string, message: string): TRPCError {
  const trpcCode = toTrpcErrorCode(code);
  if (trpcCode === 'PRECONDITION_FAILED' && message === PEER_OFFLINE_MESSAGE) return peerOffline();
  if (trpcCode === 'BAD_REQUEST' && message === INVALID_GIT_URL_MESSAGE) return invalidGitUrl();
  return new TRPCError({ code: trpcCode, message });
}
