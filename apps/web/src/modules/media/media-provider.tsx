import { useMutation, useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { createContext, useContext, type ReactNode } from 'react';
import { useModuleOffline } from '../../lib/node-state.ts';
import { useModuleEnabled } from '../../lib/module-enabled.ts';
import { useConnectionLost, useTRPC, useTRPCClient } from '../../lib/trpc.ts';

function useMediaSource() {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const enabled = useModuleEnabled('media');
  const offline = useModuleOffline('media');
  const mediaOn = enabled && !offline;
  const media = useSubscription(trpc.media.onState.subscriptionOptions(undefined, { enabled: mediaOn }));
  const state = mediaOn ? media.data : undefined;
  const artKey = state?.artKey;
  const options = trpc.media.art.queryOptions();
  const artwork = useQuery({
    queryKey: [...options.queryKey, artKey],
    queryFn: async () => {
      const art = await client.media.art.query();
      // Only a matching cover earns infinite freshness; a transient miss or track race must be retryable.
      if (!art || art.key !== artKey) throw new Error('Artwork not ready');
      return art;
    },
    enabled: mediaOn && Boolean(artKey),
    staleTime: Infinity,
    retry: 2,
  });
  const playPause = useMutation(trpc.media.playPause.mutationOptions({ meta: { inlineError: true } }));
  const next = useMutation(trpc.media.next.mutationOptions({ meta: { inlineError: true } }));
  const previous = useMutation(trpc.media.previous.mutationOptions({ meta: { inlineError: true } }));
  const seek = useMutation(trpc.media.seek.mutationOptions());
  const connectionLost = useConnectionLost();
  return {
    state,
    art: artwork.data?.key === artKey ? artwork.data : null,
    playing: state?.status === 'Playing',
    disabled: !state || connectionLost || playPause.isPending || next.isPending || previous.isPending,
    connectionLost,
    playPause,
    next,
    previous,
    seek,
  };
}
const MediaContext = createContext<ReturnType<typeof useMediaSource> | null>(null);
export function MediaProvider({ children }: { children: ReactNode }) {
  const value = useMediaSource();
  return <MediaContext value={value}>{children}</MediaContext>;
}
export function useMedia() {
  const context = useContext(MediaContext);
  if (!context) throw new Error('MediaProvider is required');
  return context;
}
