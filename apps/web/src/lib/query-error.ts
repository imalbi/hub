import { isTRPCClientError } from '@trpc/client';
import type { AppRouter } from '@hub/server';
import { isPeerOfflineError } from './peer-error.ts';

export interface QueryErrorMeta {
  inlineError?: boolean;
}

const QUIET_CODES = new Set(['UNAUTHORIZED', 'FORBIDDEN']);

/** Decides whether a failed query should raise the shared fallback error toast. */
export function shouldToastQueryError(
  error: unknown,
  context: { hasData: boolean; failures: number; meta: QueryErrorMeta | undefined },
): boolean {
  if (context.hasData || context.meta?.inlineError) return false;
  // A query that polls would raise the toast again at every round.
  if (context.failures > 1) return false;
  if (isPeerOfflineError(error)) return false;
  if (!isTRPCClientError<AppRouter>(error) || !error.data?.code) return false;
  return !QUIET_CODES.has(error.data.code);
}
