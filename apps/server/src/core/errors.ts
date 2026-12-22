import { TRPCError } from '@trpc/server';

export type ErrorReason = 'peer_offline' | 'invalid_git_url';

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

const reasons = new WeakMap<TRPCError, ErrorReason>();

function withReason(error: TRPCError, reason: ErrorReason): TRPCError {
  reasons.set(error, reason);
  return error;
}

/** Builds the typed `PRECONDITION_FAILED` error when the peer node is offline. */
export function peerOffline(cause?: unknown): TRPCError {
  const error =
    cause !== undefined
      ? new TRPCError({ code: 'PRECONDITION_FAILED', message: PEER_OFFLINE_MESSAGE, cause })
      : new TRPCError({ code: 'PRECONDITION_FAILED', message: PEER_OFFLINE_MESSAGE });
  return withReason(error, 'peer_offline');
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
