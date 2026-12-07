import { createContext, createElement, useContext, useEffect, useRef, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useToken } from './auth.ts';
import { useTRPC } from './trpc.ts';

function useNodesSubscription() {
  const trpc = useTRPC();
  const token = useToken();
  const session = useQuery(trpc.pairing.session.queryOptions());
  const enabled = Boolean(token || session.data?.kind === 'loopback');
  return useSubscription(trpc.nodes.onState.subscriptionOptions(undefined, { enabled }));
}

export type NodesState = NonNullable<ReturnType<typeof useNodesSubscription>['data']>;

const NodeStateContext = createContext<NodesState | undefined>(undefined);

export function NodeStateProvider({ children }: { children: ReactNode }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const state = useNodesSubscription();
  const moduleSig = state.data
    ? Object.entries(state.data.remoteModules)
        .map(([name, mod]) => `${name}:${mod.online ? '1' : '0'}`)
        .toSorted()
        .join(',')
    : null;
  const prevSig = useRef<string | null>(null);
  useEffect(() => {
    if (moduleSig === null || prevSig.current === moduleSig) return;
    prevSig.current = moduleSig;
    // Refresh registry-driven UI (such as command palette actions) when remote module reachability changes.
    void queryClient.invalidateQueries({ queryKey: trpc.registry.list.queryKey() });
  }, [moduleSig, queryClient, trpc]);
  return createElement(NodeStateContext, { value: state.data }, children);
}

export function useNodeState() {
  return useContext(NodeStateContext);
}

export function useModuleOffline(name: string): boolean {
  return useNodeState()?.remoteModules[name]?.online === false;
}
