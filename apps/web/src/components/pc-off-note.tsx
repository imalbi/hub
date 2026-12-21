import { PowerIcon } from '@phosphor-icons/react';
import { RegistryButton } from './registry-button.tsx';
import { EmptyState } from './ui/empty-state.tsx';
import { useWake } from '../modules/wake/use-wake.ts';
import { m } from '../paraglide/messages.js';

function PcOffNoteView({
  compact = false,
  description,
  target,
  onWake,
}: {
  compact?: boolean;
  description?: string;
  target: string | null | undefined;
  onWake: () => Promise<unknown>;
}) {
  const icon = <PowerIcon className="size-icon" aria-hidden />;

  if (compact) {
    return (
      <EmptyState
        scene="offline"
        variant="compact"
        icon={icon}
        title={m.pc_off()}
        description={description ?? m.pc_off_compact_description()}
        className="flex-1"
      >
        {target ? <RegistryButton secondary icon={icon} label={m.wake_title()} action={onWake} /> : undefined}
      </EmptyState>
    );
  }

  return (
    <EmptyState
      scene="offline"
      variant="default"
      title={m.pc_off()}
      description={description ?? (target ? m.pc_off_description() : m.pc_off_no_wake_hint())}
      action={
        target
          ? {
              label: m.wake_title(),
              icon,
              pendingLabel: m.wake_pending(),
              successLabel: m.wake_success(),
              errorLabel: m.wake_retry(),
              onAction: onWake,
            }
          : undefined
      }
    />
  );
}

/** Pure view used by the Design System preview where no tRPC provider is mounted. */
export function PcOffNotePreview({
  compact = false,
  description,
  target = 'pc-main',
  onWake,
}: {
  compact?: boolean;
  description?: string;
  target?: string | null | undefined;
  onWake: () => Promise<unknown>;
}) {
  return <PcOffNoteView compact={compact} description={description} target={target} onWake={onWake} />;
}

/** Placeholder shown when the PC node is offline, offering Wake-on-LAN or setup guidance. */
export function PcOffNote({ compact = false, description }: { compact?: boolean; description?: string }) {
  const { target, sendAsync } = useWake();
  return <PcOffNoteView compact={compact} description={description} target={target} onWake={sendAsync} />;
}
