import { useMutation, useQuery } from '@tanstack/react-query';
import { PowerIcon } from '@phosphor-icons/react';
import { Tile } from '../../components/tile.tsx';
import { toast } from '../../components/ui/toast-stack.tsx';
import { useConnectionLost, useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';

export function WakeTile() {
  const trpc = useTRPC();
  const stale = useConnectionLost();
  const targets = useQuery(trpc.wake.targets.queryOptions());
  const send = useMutation(
    trpc.wake.send.mutationOptions({
      onSuccess: () => {
        toast.success(m.wake_sent());
      },
    }),
  );
  const target = targets.data?.[0];
  return (
    <Tile
      icon={PowerIcon}
      label={m.wake_title()}
      state={target ? m.wake_state() : m.wake_no_target()}
      disabled={!target}
      pending={send.isPending}
      error={send.isError}
      stale={stale}
      onPress={() => {
        if (target) send.mutate({ target });
      }}
    />
  );
}
