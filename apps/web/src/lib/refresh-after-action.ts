import type { QueryClient } from '@tanstack/react-query';

export const DEFAULT_STALE_TIME_MS = 30_000;
export const REGISTRY_LIST_STALE_TIME_MS = 5 * 60_000;
export const REGISTRY_LIST_QUERY_KEY = [['registry', 'list']] as const;

const SEARCH_PROCEDURES = new Set(['search', 'searchRecords', 'searchPlaylists']);
const NON_WRITE_STEP_STATUSES = new Set(['awaiting confirmation', 'refused', 'skipped']);

/** True when a query should refresh after a mutating action; skips registry.list and record or module searches. */
export function shouldInvalidateAfterAction(queryKey: readonly unknown[]): boolean {
  const head = queryKey[0];
  if (head === 'palette-records') return false;
  if (!Array.isArray(head)) return true;
  if (head[0] === 'registry' && head[1] === 'list') return false;
  const nested = queryKey[1];
  if (Array.isArray(nested) && typeof nested[0] === 'string' && SEARCH_PROCEDURES.has(nested[0])) {
    return false;
  }
  if (typeof head[1] === 'string' && SEARCH_PROCEDURES.has(head[1])) {
    return false;
  }
  return true;
}

/** Invalidates cached data after a write without re-reading registry.list or expensive live record searches. */
export function refreshAfterAction(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: (query) => shouldInvalidateAfterAction(query.queryKey),
  });
}

/** True when an assistant or voice answer ran a step that may have written; unknown steps count as writes. */
export function answerMayHaveWritten(
  answer: { steps: readonly { path: string; status: string }[] } | null | undefined,
  registryByPath?: ReadonlyMap<string, { kind: string }>,
): boolean {
  if (!answer) return false;
  for (const step of answer.steps) {
    if (NON_WRITE_STEP_STATUSES.has(step.status)) continue;
    // A failed action may have written before it failed; a failed read has not.
    if ((step.status === 'done' || step.status === 'failed') && registryByPath?.get(step.path)?.kind === 'query')
      continue;
    return true;
  }
  return false;
}
