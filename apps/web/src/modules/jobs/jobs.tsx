import { EmptyState } from '../../components/ui/empty-state.tsx';
import { LoadingSkeleton } from '../../components/ui/loading-skeleton.tsx';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useCallback, useState } from 'react';
import { HoldButton } from '../../components/hold-button.tsx';
import { LogStream, type LogLine } from '../../components/ui/log-stream.tsx';
import { useTRPC, useTRPCClient } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import { useNow } from '../../lib/use-now.ts';
import { AnimatedRow, AnimatedRows } from '../../components/animated-list.tsx';
import { ProgressBar } from '../../components/progress-bar.tsx';
import { StatusDot, type StatusTone } from '../../components/status-dot.tsx';
import { PhoneDetail } from '../../components/phone-detail.tsx';
import { useNarrow } from '../../lib/use-narrow.ts';
import { barValue, daysAgo, groupByDay, jobDuration } from './job-days.ts';

function useJobsSubscription() {
  const trpc = useTRPC();
  return useSubscription(trpc.jobs.onUpdate.subscriptionOptions());
}

export function useJobs() {
  return useJobsSubscription().data ?? [];
}

const statusLabels: Record<string, () => string> = {
  queued: m.jobs_status_queued,
  running: m.jobs_status_running,
  completed: m.jobs_status_completed,
  failed: m.jobs_status_failed,
  timeout: m.jobs_status_timeout,
  cancelled: m.jobs_cancelled,
};

const statusTones: Record<string, StatusTone> = {
  running: 'accent',
  completed: 'success',
  failed: 'danger',
  timeout: 'danger',
};

function durationText(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return m.duration_seconds({ value: seconds });
  if (seconds < 3600) return m.jobs_duration_minutes({ minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
  return m.duration_hours_minutes({ hours: Math.floor(seconds / 3600), minutes: Math.floor((seconds % 3600) / 60) });
}

function dayHeading(startedAt: number, now: number) {
  const back = daysAgo(startedAt, now);
  const date = new Date(startedAt).toLocaleDateString('it-IT', { day: 'numeric', month: 'long' });
  if (back <= 0) return m.jobs_today();
  return back === 1 ? m.jobs_yesterday({ date }) : date;
}

type Line = { id: number; at: number; stream: 'stdout' | 'stderr'; message: string };
function toLog(line: Line): LogLine {
  return { id: String(line.id), at: line.at, level: line.stream === 'stdout' ? 'info' : 'warn', message: line.message };
}

function JobOutput({ jobId }: { jobId: string }) {
  const client = useTRPCClient();
  // The socket subscription must survive unrelated parent renders.
  const subscribe = useCallback(
    (push: (lines: LogLine | LogLine[]) => void) => {
      let ready = false;
      let stopped = false;
      const pending: Line[] = [];
      const sub = client.jobs.onOutput.subscribe(
        { jobId },
        {
          onStarted() {
            if (ready || stopped) return;
            void client.jobs.output
              .query({ jobId })
              .then((lines) => {
                if (stopped) return;
                const merged = new Map([...lines, ...pending].map((line) => [line.id, line]));
                push([...merged.values()].toSorted((a, b) => a.id - b.id).map(toLog));
                ready = true;
              })
              .catch(() => {
                if (!stopped) {
                  push(pending.map(toLog));
                  ready = true;
                }
              });
          },
          onData(line) {
            if (ready) push(toLog(line));
            else pending.push(line);
          },
        },
      );
      return () => {
        stopped = true;
        sub.unsubscribe();
      };
    },
    [client, jobId],
  );
  return (
    <LogStream
      subscribe={subscribe}
      copy={{
        title: m.jobs_log_title(),
        live: m.jobs_live(),
        paused: m.jobs_paused(),
        waiting: m.jobs_waiting(),
        newLines: m.jobs_new(),
        search: m.jobs_search(),
        levels: m.jobs_levels(),
        errors: m.jobs_errors(),
        warnings: m.jobs_warnings(),
        info: m.jobs_info(),
        debug: m.jobs_debug(),
        copied: m.jobs_copied(),
        copy: m.jobs_copy(),
        bottom: m.jobs_bottom(),
        start: m.jobs_log_start(),
        loading: m.jobs_log_loading(),
        earlier: m.jobs_log_earlier(),
        noMatch: m.jobs_no_match(),
        firstLine: m.jobs_first_line(),
        resumed: (count) => m.jobs_resumed({ count }),
        held: m.jobs_held(),
      }}
    />
  );
}

export function JobsPage() {
  const { data } = useJobsSubscription();
  const jobs = data ?? [];
  const trpc = useTRPC();
  const registry = useQuery(trpc.registry.list.queryOptions());
  const cancel = useMutation(trpc.jobs.cancel.mutationOptions({ meta: { inlineError: true } }));
  const [selected, setSelected] = useState<string | null>(null);
  const now = useNow(jobs.some((job) => job.status === 'running') ? 'clock' : null);
  const narrow = useNarrow();
  const chosen = jobs.find((job) => job.id === selected);
  // The desk shows the list and one log side by side; the phone one of the two, the log only once tapped.
  const current = narrow ? chosen : (chosen ?? jobs[0]);
  const label = (action: string) => registry.data?.find((item) => item.path === action)?.label ?? action;
  if (data === undefined) {
    return (
      <div className="flex min-h-0 flex-1 gap-lg pb-xl">
        <section aria-label={m.jobs_title()} className="flex w-full min-w-0 flex-col gap-sm md:w-1/3">
          <LoadingSkeleton label={m.tile_loading()} rows={4} />
        </section>
      </div>
    );
  }
  if (data.length === 0) {
    return (
      <section aria-label={m.jobs_title()} className="flex min-h-0 flex-1 items-center justify-center pb-xl">
        <EmptyState title={m.jobs_empty()} />
      </section>
    );
  }
  const list = (
    <section
      aria-label={m.jobs_title()}
      className="flex min-w-0 flex-col gap-lg overflow-y-auto max-md:-mx-md max-md:flex-1 max-md:px-md max-md:pb-phone-clear md:w-1/3 md:[scrollbar-gutter:stable] md:pr-xs"
    >
      {groupByDay(jobs, now).map((group) => (
        <div key={group.key} className="flex flex-col gap-xs">
          <h3 className="px-md text-caps text-muted-foreground">{dayHeading(group.startedAt, now)}</h3>
          <ul className="flex flex-col rounded-lg border border-border p-2xs">
            <AnimatedRows>
              {group.jobs.map((job, index) => {
                const duration = jobDuration(job, now);
                const tone = statusTones[job.status] ?? 'muted';
                const state = job.status === 'completed' ? '' : statusLabels[job.status]?.();
                return (
                  <AnimatedRow key={job.id} className={index === 0 ? '' : 'border-t border-dashed border-border'}>
                    <button
                      type="button"
                      onClick={() => setSelected(job.id)}
                      aria-pressed={current?.id === job.id}
                      className={`flex w-full cursor-pointer flex-col gap-xs rounded-md px-md py-sm text-left ${current?.id === job.id ? 'bg-muted' : ''}`}
                    >
                      <span className="flex items-center gap-sm max-md:flex-wrap">
                        <StatusDot tone={tone} size="md" pulse={job.status === 'running'} />
                        <span className="min-w-0 flex-1 text-label md:truncate">{label(job.action)}</span>
                        <span className="flex shrink-0 items-center gap-sm max-md:basis-full">
                          {state && (
                            <span
                              className={`shrink-0 text-caption ${tone === 'accent' ? 'text-accent' : tone === 'danger' ? 'text-danger' : 'text-muted-foreground'}`}
                            >
                              {state}
                            </span>
                          )}
                          <span className="shrink-0 text-caption text-muted-foreground tabular-nums">
                            {new Date(job.startedAt).toLocaleTimeString('it-IT', {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}{' '}
                            · {durationText(duration)}
                          </span>
                        </span>
                      </span>
                      <ProgressBar
                        height="hairline"
                        tone={tone === 'success' || tone === 'muted' ? 'muted' : tone}
                        value={barValue(duration, group.longest)}
                      />
                    </button>
                  </AnimatedRow>
                );
              })}
            </AnimatedRows>
          </ul>
        </div>
      ))}
    </section>
  );
  const detail = (
    <section aria-label={m.jobs_log_title()} className="flex min-h-0 min-w-0 flex-1 flex-col gap-md">
      {current && (
        <>
          {(current.status === 'queued' || current.status === 'running') && (
            <HoldButton
              className="self-start"
              label={m.jobs_cancel_hold()}
              idle={m.jobs_cancel()}
              done={m.jobs_cancelled()}
              onConfirm={() => cancel.mutateAsync({ jobId: current.id, confirmed: true })}
            />
          )}
          <JobOutput key={current.id} jobId={current.id} />
        </>
      )}
    </section>
  );
  if (narrow) {
    if (!current) return <div className="flex min-h-0 flex-1">{list}</div>;
    return (
      <PhoneDetail onBack={() => setSelected(null)}>
        <h3 className="text-title">{label(current.action)}</h3>
        {detail}
      </PhoneDetail>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 gap-lg pb-xl">
      {list}
      {detail}
    </div>
  );
}
