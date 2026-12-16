import { useQuery } from '@tanstack/react-query';
import { Panel } from '../../components/panel.tsx';
import { LoadingSkeleton } from '../../components/ui/loading-skeleton.tsx';
import { useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';

/** Impostazioni > IA: live status of the local and cloud lanes plus the cloud privacy notice. */
export function IaSettingsPanel() {
  const trpc = useTRPC();
  const status = useQuery(trpc.ia.status.queryOptions());
  const paused = status.data?.cloud.pausedUntil !== null && status.data?.cloud.pausedUntil !== undefined;

  const { local: localOn } = status.data?.lanes ?? {};
  return (
    <Panel title={m.ia_status_title()} subtitle={m.ia_privacy_note()} className="max-w-dialog-md">
      {status.isPending ? (
        <LoadingSkeleton label={m.tile_loading()} rows={2} />
      ) : status.isError ? (
        <p className="text-body text-muted-foreground">{m.tile_unavailable()}</p>
      ) : (
        <dl className="grid grid-cols-1 gap-sm sm:grid-cols-2">
          <div className="flex flex-col gap-2xs rounded-md border border-border p-md">
            <dt className="text-label text-muted-foreground">{m.ia_status_local()}</dt>
            <dd className="text-body">{localOn ? m.ia_status_on() : m.ia_status_off()}</dd>
          </div>
          <div className="flex flex-col gap-2xs rounded-md border border-border p-md">
            <dt className="text-label text-muted-foreground">{m.ia_status_cloud()}</dt>
            <dd className="flex flex-col gap-2xs text-body">
              <span>{status.data.lanes.cloud ? m.ia_status_on() : m.ia_status_off()}</span>
              {status.data.lanes.cloud && (
                <span className="text-label text-muted-foreground tabular-nums">
                  {m.ia_status_window({
                    used: String(status.data.cloud.windowCount),
                    limit: String(status.data.cloud.perMinute),
                  })}
                </span>
              )}
              {paused && <span className="text-label text-danger">{m.ia_status_paused()}</span>}
            </dd>
          </div>
        </dl>
      )}
    </Panel>
  );
}
