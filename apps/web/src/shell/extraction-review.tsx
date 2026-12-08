import { ExtractionRecord } from './extraction-record.tsx';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@hub/server';
import { Input } from '../components/ui/input.tsx';
import { AboutLink } from '../modules/notes/about-link.tsx';
import { formatPeerError } from '../lib/peer-error.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';

type Item = inferRouterOutputs<AppRouter>['extraction']['reviews'][number];
export const extractionButton =
  'min-h-touch cursor-pointer rounded-full border border-border px-md py-xs text-label disabled:cursor-default disabled:opacity-50';
const applicationStates = {
  pending: m.extraction_pending,
  interviewing: m.extraction_interviewing,
  offer: m.extraction_offer,
  rejected: m.extraction_job_rejected,
  withdrawn: m.extraction_withdrawn,
  expired: m.extraction_expired,
};
function applicationState(value: unknown) {
  return typeof value === 'string' && value in applicationStates
    ? Object.entries(applicationStates).find(([key]) => key === value)?.[1]()
    : null;
}
const states = {
  ready: m.extraction_ready,
  done: m.extraction_done,
  failed: m.extraction_failed,
  executing: m.extraction_executing,
  rejected: m.extraction_rejected,
  superseded: m.extraction_superseded,
};
export function ExtractionReview({
  item,
  replace,
  refresh,
  compact = false,
  onOpen,
}: {
  item: Item;
  replace: (old: string, next: string) => void;
  refresh: () => void;
  compact?: boolean;
  onOpen?: () => void;
}) {
  const { review, state, stale } = item;
  const trpc = useTRPC();
  const [editing, setEditing] = useState(false);
  const field =
    review.kind === 'note'
      ? 'text'
      : review.action === 'lavoro.addInterview'
        ? 'label'
        : review.kind === 'calendar'
          ? 'title'
          : 'reason';
  const [value, setValue] = useState(typeof review.input[field] === 'string' ? review.input[field] : '');
  const edit = useMutation(trpc.extraction.edit.mutationOptions({ onSuccess: (next) => replace(review.id, next.id) }));
  const reject = useMutation(trpc.extraction.reject.mutationOptions({ onSuccess: refresh }));
  const request = useMutation(trpc.extraction.request.mutationOptions({ onSuccess: refresh }));
  const busy = edit.isPending || reject.isPending || request.isPending;
  const compactError = reject.error ?? request.error;
  const actionError = edit.error ?? reject.error ?? request.error;
  const ready = state === 'ready' && !stale;
  const label =
    review.kind === 'note'
      ? m.extraction_note()
      : review.kind === 'calendar'
        ? m.extraction_calendar()
        : m.extraction_job();
  if (compact)
    return (
      <section
        aria-label={label}
        className="flex min-w-0 items-center gap-md border-b border-dashed border-border py-xs last:border-0"
      >
        <div className="min-w-0 flex-1">
          <p className="truncate text-label font-semibold">
            {typeof review.input[field] === 'string' ? review.input[field] : label}
          </p>
          <p className="truncate text-caption text-muted-foreground">
            {label} · {review.source.title ?? review.source.source}
          </p>
          {stale && <p role="alert">{m.extraction_stale()}</p>}
          {review.blocked && <p role="alert">{m.extraction_blocked()}</p>}
        </div>
        <button
          type="button"
          className={extractionButton}
          disabled={busy || !ready || !!review.blocked}
          onClick={() => request.mutate({ id: review.id })}
        >
          {m.dock_confirm()}
        </button>
        <button
          type="button"
          className={extractionButton}
          disabled={busy}
          onClick={() => reject.mutate({ id: review.id })}
        >
          {m.dock_discard()}
        </button>
        <button type="button" className={extractionButton} onClick={onOpen}>
          {m.dock_open()}
        </button>
        {compactError && <p role="alert">{formatPeerError(compactError, m.pc_off(), m.extraction_error())}</p>}
      </section>
    );
  return (
    <section aria-label={label} className="flex min-w-0 flex-col gap-sm rounded-lg border border-border p-md">
      <h3 className="text-title">{label}</h3>
      <output>{states[state]()}</output>
      {stale && state === 'ready' && <p role="alert">{m.extraction_stale()}</p>}
      {review.blocked && <p role="alert">{m.extraction_blocked()}</p>}
      <div className="flex flex-wrap gap-sm">
        <AboutLink about={review.source} />
        <ExtractionRecord reference={review.source} />
      </div>
      {review.target && (
        <AboutLink
          about={{ ...review.target, title: typeof review.input.key === 'string' ? review.input.key : label }}
        />
      )}
      <p className="text-caption break-words whitespace-pre-wrap">
        {m.extraction_evidence()}: {review.evidence}
      </p>
      <p className="break-words whitespace-pre-wrap">
        {typeof review.input[field] === 'string' ? review.input[field] : label}
      </p>
      {review.date && (
        <p className="text-caption">
          {review.date.day} · {review.date.time} · {review.date.timezone}
        </p>
      )}
      {typeof review.input.end === 'string' && (
        <p>
          {m.extraction_end()}: {review.input.end}
        </p>
      )}
      {typeof review.input.person === 'string' && (
        <p>
          {m.extraction_person()}: {review.input.person}
        </p>
      )}
      {applicationState(review.input.status) && (
        <p>
          {m.extraction_status()}: {applicationState(review.input.status)}
        </p>
      )}
      {typeof review.input.closedAt === 'number' && (
        <p>
          {m.extraction_closed()}:{' '}
          {new Date(review.input.closedAt).toLocaleString('it-IT', { timeZone: review.timezone })}
        </p>
      )}
      {review.unknownFields.length > 0 && (
        <p role="alert">
          {m.extraction_unknown()}: {review.unknownFields.join(', ')}
        </p>
      )}
      {editing && (
        <form
          className="flex flex-col gap-sm"
          onSubmit={(event) => {
            event.preventDefault();
            edit.mutate({ id: review.id, input: { ...review.input, [field]: value } });
          }}
        >
          <Input
            label={m.extraction_field()}
            value={value}
            onValueChange={setValue}
            maxLength={review.kind === 'note' ? 280 : 200}
            required={review.kind !== 'job'}
          />
          <button className={extractionButton} disabled={busy || !ready}>
            {m.extraction_save()}
          </button>
        </form>
      )}
      {state === 'ready' && (
        <div className="flex flex-wrap gap-sm">
          <button
            type="button"
            className={extractionButton}
            disabled={busy || !ready}
            onClick={() => setEditing(!editing)}
          >
            {m.extraction_edit()}
          </button>
          <button
            type="button"
            className={extractionButton}
            disabled={busy}
            onClick={() => reject.mutate({ id: review.id })}
          >
            {m.extraction_reject()}
          </button>
          <button
            type="button"
            className={extractionButton}
            disabled={busy || !ready || !!review.blocked || editing}
            onClick={() => request.mutate({ id: review.id })}
          >
            {m.extraction_request()}
          </button>
        </div>
      )}
      {actionError && <p role="alert">{formatPeerError(actionError, m.pc_off(), m.extraction_error())}</p>}
      {state === 'failed' && <p role="alert">{m.extraction_failed_hint()}</p>}
      {state === 'done' &&
        typeof item.outcome === 'object' &&
        item.outcome !== null &&
        'id' in item.outcome &&
        typeof item.outcome.id === 'string' && (
          <ExtractionRecord
            reference={{ source: review.kind === 'calendar' ? 'calendar' : 'notes', id: item.outcome.id }}
            day={review.date?.day}
          />
        )}
    </section>
  );
}
