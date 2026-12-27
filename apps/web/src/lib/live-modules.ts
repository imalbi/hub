import type { QueryClient } from '@tanstack/react-query';
import { keyPath } from './kept.ts';
import { shouldInvalidateAfterAction } from './refresh-after-action.ts';

/** Modules whose open pages follow changes made elsewhere; their own page mutations refresh their queries. */
export const LIVE_MODULES: ReadonlySet<string> = new Set(['calendar']);

/** Tells this page apart from the others, for one load. Not a secret; `crypto.randomUUID` needs HTTPS. */
export const PAGE_ID = Math.random().toString(36).slice(2);

/** Sent only with a live module's own calls: the server then does not announce the change back to this page. */
export function pageHeader(operations: readonly { path: string }[]): { 'x-hub-page'?: string } {
  return operations.every(({ path }) => LIVE_MODULES.has(path.split('.')[0] ?? '')) ? { 'x-hub-page': PAGE_ID } : {};
}

/** A hidden page only marks its queries stale: TanStack Query reads them again when it is looked at. */
export function refreshModules(
  queryClient: QueryClient,
  modules: readonly string[],
  { hidden, cancelRefetch = true }: { hidden: boolean; cancelRefetch?: boolean },
) {
  const live = new Set(modules.filter((name) => LIVE_MODULES.has(name)));
  if (!live.size) return Promise.resolve();
  return queryClient.invalidateQueries(
    {
      predicate: ({ queryKey }) => live.has(keyPath(queryKey)[0] ?? '') && shouldInvalidateAfterAction(queryKey),
      refetchType: hidden ? 'none' : 'active',
    },
    { cancelRefetch },
  );
}
