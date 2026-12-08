import { useMutation, useQueryClient } from '@tanstack/react-query';
import { StatusDot } from '../components/status-dot.tsx';
import { useNodeState } from '../lib/node-state.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';

const timeFormat = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });

/** Calm single-row status bar shown on `/desk` when running on a replica fallback or after divergent failback. */
export function FallbackBanner() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const state = useNodeState();
  const dismiss = useMutation({
    ...trpc.nodes.dismissFallbackNotice.mutationOptions(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: trpc.nodes.state.queryKey() });
    },
  });

  if (state?.fallback) {
    const time = timeFormat.format(new Date(state.fallback.replicaAt));
    return (
      <output className="mr-xl mb-md flex shrink-0 items-center gap-sm rounded-lg border border-border bg-surface px-lg py-sm text-label text-foreground">
        <StatusDot tone="accent" size="md" />
        <span>{m.fallback_banner({ time })}</span>
      </output>
    );
  }

  if (state?.fallbackNotice) {
    const notice = state.fallbackNotice;
    return (
      <output className="mr-xl mb-md flex shrink-0 items-center justify-between gap-md rounded-lg border border-border bg-surface px-lg py-sm text-label text-foreground">
        <div className="flex min-w-0 items-center gap-sm">
          <StatusDot tone="accent" size="md" />
          <span>{m.fallback_notice({ date: notice.backupDate })}</span>
        </div>
        <button
          type="button"
          disabled={dismiss.isPending}
          onClick={() => dismiss.mutate()}
          className="min-h-touch shrink-0 rounded-full border border-border px-md text-label text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
        >
          {m.fallback_notice_dismiss()}
        </button>
      </output>
    );
  }

  return null;
}
