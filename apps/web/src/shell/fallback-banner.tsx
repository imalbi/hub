import { useMutation, useQueryClient } from '@tanstack/react-query';
import { StatusDot } from '../components/status-dot.tsx';
import { useNodeState } from '../lib/node-state.ts';
import { useKeptNote } from '../lib/persist.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { ActionButton } from '../components/ui/action-button.tsx';

const timeFormat = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });

// `desk-notice` in `index.css`: on the phone the row clears the status bar in place of the page below it.
const ROW =
  'desk-notice mr-xl mb-md flex shrink-0 items-center rounded-lg border border-border bg-surface px-lg py-sm text-label text-foreground max-md:mx-md max-md:mb-0';

/** Calm single-row status bar shown on `/desk` when running on a replica fallback or after divergent failback. */
export function FallbackBanner() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const state = useNodeState();
  const kept = useKeptNote();
  const dismiss = useMutation({
    ...trpc.nodes.dismissFallbackNotice.mutationOptions(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: trpc.nodes.state.queryKey() });
    },
  });

  if (state?.fallback) {
    const time = timeFormat.format(new Date(state.fallback.replicaAt));
    return (
      <output className={`${ROW} gap-sm`}>
        <StatusDot tone="accent" size="md" />
        <span>{m.fallback_banner({ time })}</span>
      </output>
    );
  }

  if (state?.fallbackNotice) {
    const notice = state.fallbackNotice;
    return (
      <output className={`${ROW} justify-between gap-md`}>
        <div className="flex min-w-0 items-center gap-sm">
          <StatusDot tone="accent" size="md" />
          <span>{m.fallback_notice({ date: notice.backupDate })}</span>
        </div>
        <ActionButton
          variant="outline"
          disabled={dismiss.isPending}
          onClick={() => dismiss.mutate()}
          className="shrink-0"
        >
          {m.fallback_notice_dismiss()}
        </ActionButton>
      </output>
    );
  }

  if (kept) {
    return (
      <output className={`${ROW} gap-sm`}>
        <StatusDot tone="accent" size="md" />
        <span>{kept}</span>
      </output>
    );
  }

  return null;
}
