import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from '../../components/ui/toast-stack.tsx';
import { useNodeState } from '../../lib/node-state.ts';
import { useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import { allAwake } from './awake.ts';

/** Shared wake-on-LAN target discovery and trigger for WakeTile and PcOffNote. */
export function useWake() {
  const trpc = useTRPC();
  const targets = useQuery(trpc.wake.targets.queryOptions());
  const send = useMutation(
    trpc.wake.send.mutationOptions({
      meta: { inlineError: true },
      onSuccess: () => {
        toast.success(m.wake_sent());
      },
    }),
  );
  const target = targets.data?.[0];
  const awake = allAwake(target ? [target] : [], useNodeState());
  return {
    target,
    awake,
    pending: send.isPending,
    error: send.isError,
    sendSync: () => {
      if (target) send.mutate({ target });
    },
    sendAsync: async () => {
      if (target) await send.mutateAsync({ target });
    },
  };
}
