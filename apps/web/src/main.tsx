import { ModuleAvailabilityProvider } from './lib/enabled-modules.ts';
import { NodeStateProvider } from './lib/node-state.ts';
import { HotkeysProvider, type HotkeysProviderOptions } from '@tanstack/react-hotkeys';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpBatchLink, httpLink, splitLink, wsLink } from '@trpc/client';
import type { AppRouter } from '@hub/server';
import { RouterProvider, createRouter } from '@tanstack/react-router';
import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { getToken, useIsGuest } from './lib/auth.ts';
import { keptEntries } from './lib/kept.ts';
import { pageHeader } from './lib/live-modules.ts';
import { useLiveData } from './lib/use-live-data.ts';
import { moduleUIs } from './lib/modules.ts';
import { isStillStored, keepOnDevice } from './lib/persist.ts';
import { routeTree } from './routeTree.gen.ts';
import { toast } from './components/ui/toast-stack.tsx';
import { shouldToastMutationError, shouldToastQueryError, type QueryErrorMeta } from './lib/query-error.ts';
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
    mutationMeta: QueryErrorMeta;
  }
}

const QUERY_ERROR_TOAST_ID = 'query-error';
const MUTATION_ERROR_TOAST_ID = 'mutation-error';

trackStandaloneGap();
trackKeyboardInset();
/** Whether the server itself has said, since the app opened, that this module is on; true for what is not a module. */
function isOn(name: string) {
  if (!moduleUIs.some((ui) => ui.name === name)) return true;
  const list = queryClient.getQueryCache().find<string[]>({ queryKey: [['modules', 'enabled']], exact: false });
  return list !== undefined && !isStillStored(list) && Boolean(list.state.data?.includes(name));
}
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: DEFAULT_STALE_TIME_MS,
    },
  },
  queryCache: new QueryCache({
    onError: (error, query) => {
      const { data, errorUpdateCount } = query.state;
      if (
        shouldToastQueryError(error, {
          hasData: data !== undefined,
          failures: errorUpdateCount,
          meta: query.meta,
          isOn,
        })
      ) {
        toast.error(m.query_load_error(), { id: QUERY_ERROR_TOAST_ID });
      }
    },
  }),
  mutationCache: new MutationCache({
    onError: (error, _variables, _context, mutation) => {
      if (
        shouldToastMutationError(error, {
          meta: mutation.meta,
          hasOnError: Boolean(mutation.options.onError),
        })
      ) {
        toast.error(m.palette_error(), { id: MUTATION_ERROR_TOAST_ID });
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
        false: httpBatchLink({
          url: '/trpc',
          headers: ({ opList }) => ({ ...authHeaders(), ...pageHeader(opList) }),
        }),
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

// Each shortcut decides for itself when it takes the key, so it calls preventDefault in its callback; nothing is stopped
// from reaching other listeners, and a key another handler took is left alone (`docs/agents/web-shortcuts.md`).
const hotkeyDefaults: HotkeysProviderOptions = {
  hotkey: { preventDefault: false, stopPropagation: false, ignoreDefaultPrevented: true },
};

function LiveData() {
  useLiveData();
  return null;
}

/** What the whole app reads at startup, all of it closed to a guest: their page asks for nothing but its own data. */
function OwnerState({ children }: { children: ReactNode }) {
  if (useIsGuest()) return children;
  return (
    <ModuleAvailabilityProvider>
      <NodeStateProvider>{children}</NodeStateProvider>
      <LiveData />
    </ModuleAvailabilityProvider>
  );
}

const root = createRoot(document.getElementById('root')!);
// The stored data goes into the cache before the first render, so no page ever shows its loading state over it.
void keepOnDevice(queryClient, keptEntries(moduleUIs)).finally(() =>
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          <OwnerState>
            <HotkeysProvider defaultOptions={hotkeyDefaults}>
              <RouterProvider router={router} />
            </HotkeysProvider>
          </OwnerState>
        </TRPCProvider>
      </QueryClientProvider>
    </StrictMode>,
  ),
);
