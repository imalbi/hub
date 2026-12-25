import { ModuleAvailabilityProvider } from './lib/enabled-modules.ts';
import { NodeStateProvider } from './lib/node-state.ts';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpBatchLink, httpLink, splitLink, wsLink } from '@trpc/client';
import type { AppRouter } from '@hub/server';
import { RouterProvider, createRouter } from '@tanstack/react-router';
import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { getToken, useIsGuest } from './lib/auth.ts';
import { routeTree } from './routeTree.gen.ts';
import { toast } from './components/ui/toast-stack.tsx';
import { shouldToastQueryError, type QueryErrorMeta } from './lib/query-error.ts';
import {
  DEFAULT_STALE_TIME_MS,
  REGISTRY_LIST_QUERY_KEY,
  REGISTRY_LIST_STALE_TIME_MS,
} from './lib/refresh-after-action.ts';
import { m } from './paraglide/messages.js';
import { TRPCProvider, authLink, wsClient } from './lib/trpc.ts';
import './index.css';
import { trackKeyboardInset } from './lib/keyboard-inset.ts';
import { trackStandaloneGap } from './lib/standalone-gap.ts';

declare module '@tanstack/react-query' {
  interface Register {
    queryMeta: QueryErrorMeta;
  }
}

const QUERY_ERROR_TOAST_ID = 'query-error';

trackStandaloneGap();
trackKeyboardInset();
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: DEFAULT_STALE_TIME_MS,
    },
  },
  queryCache: new QueryCache({
    onError: (error, query) => {
      const { data, errorUpdateCount } = query.state;
      if (shouldToastQueryError(error, { hasData: data !== undefined, failures: errorUpdateCount, meta: query.meta })) {
        toast.error(m.query_load_error(), { id: QUERY_ERROR_TOAST_ID });
      }
    },
  }),
});
queryClient.setQueryDefaults(REGISTRY_LIST_QUERY_KEY, { staleTime: REGISTRY_LIST_STALE_TIME_MS });
const authHeaders = () => {
  const token = getToken();
  return token ? { authorization: `Bearer ${token}` } : {};
};
const trpcClient = createTRPCClient<AppRouter>({
  links: [
    authLink,
    splitLink({
      // Subscriptions need the socket; queries and mutations stay plain HTTP.
      condition: (op) => op.type === 'subscription',
      true: wsLink({ client: wsClient }),
      false: splitLink({
        // The rail and Oggi query alongside health; keep these separate so a test pinning health does not replace their answers.
        condition: (op) => op.path === 'modules.enabled',
        true: httpLink({ url: '/trpc', headers: authHeaders }),
        false: httpBatchLink({ url: '/trpc', headers: authHeaders }),
      }),
    }),
  ],
});
const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

/** What the whole app reads at startup, all of it closed to a guest: their page asks for nothing but its own data. */
function OwnerState({ children }: { children: ReactNode }) {
  if (useIsGuest()) return children;
  return (
    <ModuleAvailabilityProvider>
      <NodeStateProvider>{children}</NodeStateProvider>
    </ModuleAvailabilityProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <OwnerState>
          <RouterProvider router={router} />
        </OwnerState>
      </TRPCProvider>
    </QueryClientProvider>
  </StrictMode>,
);
