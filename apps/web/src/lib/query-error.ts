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
  context: {
    hasData: boolean;
    failures: number;
    meta: QueryErrorMeta | undefined;
    /** Whether the server has confirmed that this module is on; true for what is not a module. */
    isOn: (name: string) => boolean;
  },
): boolean {
  if (context.hasData || context.meta?.inlineError) return false;
  // A query that polls would raise the toast again at every round.
  if (context.failures > 1) return false;
  if (isPeerOfflineError(error)) return false;
  if (!isTRPCClientError<AppRouter>(error) || !error.data?.code) return false;
  // The list of modules kept on the device may still name one that was switched off: its procedures are gone, not broken.
  if (error.data.code === 'NOT_FOUND' && !context.isOn(error.data.path?.split('.')[0] ?? '')) return false;
  return !QUIET_CODES.has(error.data.code);
}

/** Decides whether a failed mutation should raise the shared fallback error toast. */
export function shouldToastMutationError(
  error: unknown,
  context: {
    meta: QueryErrorMeta | undefined;
    hasOnError: boolean;
  },
): boolean {
  if (context.meta?.inlineError || context.hasOnError) return false;
  if (isPeerOfflineError(error)) return false;
  if (isTRPCClientError<AppRouter>(error) && error.data?.code && QUIET_CODES.has(error.data.code)) return false;
  return true;
}
