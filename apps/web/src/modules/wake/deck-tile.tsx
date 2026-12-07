import { PowerIcon } from '@phosphor-icons/react';
import { Tile } from '../../components/tile.tsx';
import { useConnectionLost } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import { useWake } from './use-wake.ts';

export function WakeTile() {
  const stale = useConnectionLost();
  const { target, pending, error, sendSync } = useWake();
  return (
    <Tile
      icon={PowerIcon}
      label={m.wake_title()}
      state={target ? m.wake_state() : m.wake_no_target()}
      disabled={!target}
      pending={pending}
      error={error}
      stale={stale}
      onPress={sendSync}
    />
  );
}
