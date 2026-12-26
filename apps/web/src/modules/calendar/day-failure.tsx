import { RegistryButton } from '../../components/registry-button.tsx';
import { m } from '../../paraglide/messages.js';

type Events = { isError: boolean; data: unknown; refetch: (options: { throwOnError: true }) => Promise<unknown> };
type Notes = { data: unknown; error: unknown; reset: () => void };

/** The retry for what never loaded; null when there is data to show, even if its last refresh failed. */
export function dayRetry(events: Events, notes: Notes | null): (() => Promise<void>) | null {
  const eventsFailed = events.isError && events.data === undefined;
  const notesFailed = notes !== null && notes.data === undefined && notes.error !== null;
  if (!eventsFailed && !notesFailed) return null;
  return async () => {
    if (notesFailed) notes.reset();
    if (eventsFailed) await events.refetch({ throwOnError: true });
  };
}

export function DayFailure({ retry }: { retry: () => Promise<void> }) {
  return (
    <div role="alert" className="flex items-center justify-between gap-md py-sm">
      <p className="text-label text-muted-foreground">{m.tile_unavailable()}</p>
      <RegistryButton secondary label={m.content_retry()} action={retry} />
    </div>
  );
}
