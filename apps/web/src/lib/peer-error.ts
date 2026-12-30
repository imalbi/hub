import { isTRPCClientError } from '@trpc/client';
import type { AppRouter } from '@hub/server';

/** Returns the typed server error reason from a tRPC client error, or `null`. */
export function errorReason(error: unknown) {
  return isTRPCClientError<AppRouter>(error) ? (error.data?.reason ?? null) : null;
}

/** The fields a save refused, or none when it failed for another reason. */
export function fieldIssues(error: unknown) {
  return isTRPCClientError<AppRouter>(error) ? (error.data?.issues ?? []) : [];
}

/** True when a tRPC client error carries the `peer_offline` reason. */
export function isPeerOfflineError(error: unknown): boolean {
  return errorReason(error) === 'peer_offline';
}

/** Maps `peer_offline` to Italian copy while keeping other errors non-verbatim. */
export function formatPeerError(error: unknown, pcOffLabel: string, fallbackLabel: string): string {
  return isPeerOfflineError(error) ? pcOffLabel : fallbackLabel;
}
