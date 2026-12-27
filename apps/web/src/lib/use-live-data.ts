import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useToken } from './auth.ts';
import { LIVE_MODULES, PAGE_ID, refreshModules } from './live-modules.ts';
import { useTRPC } from './trpc.ts';

/** The page has heard the server once: any later opening follows a gap. One subscription per page. */
let listened = false;

function onChanged(queryClient: QueryClient, changed: readonly string[]) {
  const hidden = document.visibilityState === 'hidden';
  // The empty message opens every connection; after the first, changes were missed in between. A read already on
  // its way (the page just came back into view) is new enough.
  if (changed.length) void refreshModules(queryClient, changed, { hidden });
  else if (listened) void refreshModules(queryClient, [...LIVE_MODULES], { hidden, cancelRefetch: false });
  else listened = true;
}

/** Refreshes what is on screen when it changes elsewhere: the phone, the assistant, an agent, another page. */
export function useLiveData() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const token = useToken();
  const session = useQuery(trpc.pairing.session.queryOptions());
  useSubscription(
    trpc.changes.onData.subscriptionOptions(
      { page: PAGE_ID },
      {
        enabled: Boolean(token || session.data?.kind === 'loopback'),
        onData: (changed) => onChanged(queryClient, changed),
      },
    ),
  );
}
