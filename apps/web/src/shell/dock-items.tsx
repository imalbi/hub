import { useMutation, useQuery } from '@tanstack/react-query';
import { useTRPC } from '../lib/trpc.ts';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { MusicNoteIcon, SkipForwardIcon, TerminalIcon, TimerIcon } from '@phosphor-icons/react';
import { HoldButton } from '../components/hold-button.tsx';
import { RegistryButton } from '../components/registry-button.tsx';
import { useLiveModuleUIs } from '../lib/enabled-modules.ts';
import type { ModuleActivity, ModuleActivityHook } from '../lib/module-ui.ts';
import { useNow } from '../lib/use-now.ts';
import { useJobs } from '../modules/jobs/jobs.tsx';
import { Cover, PlaybackIcon } from '../modules/media/controls.tsx';
import { useMedia } from '../modules/media/media-provider.tsx';
import { time } from '../modules/media/player-bar.tsx';
import { usePomodoro } from '../modules/pomodoro/use-pomodoro.ts';
import { m } from '../paraglide/messages.js';

/** One thing in progress: what the dock counts and what the panel lists. */
type Item = {
  id: string;
  title: string;
  /** In the dock's accessible name. */
  summary: string;
  detail: string;
  progress?: number;
  /** Written in the middle of the dock instead of the icon (Pomodoro's countdown). */
  clock?: string;
  phase?: string;
  /** The row's leading mark when it is not a ring around an icon. */
  lead?: ReactNode;
  icon: ReactNode;
  href: string;
  /** Shown on the chip as a badge (several jobs in one chip). */
  count?: number;
  /** Buttons that act without leaving the page; they sit above the row's link, at its end or `below` its text. */
  controls?: ReactNode;
  below?: ReactNode;
};

const iconClass = 'size-icon';

/**
 * A thin progress line on the outer edge: a round-capped arc from 12 o'clock over a track, drawn in the viewBox so it
 * scales with the rem size of the dock and the rows. The dock's own glass border is its track, so it passes none.
 */
function Arc({ progress, track = false }: { progress?: number; track?: boolean }) {
  // Viewbox units, not sizes: a 3-unit line centred at 48.5 lies on the edge, over the dock's 1px border.
  const circle = { cx: 50, cy: 50, r: 48.5, fill: 'none', strokeWidth: 3 };
  return (
    <svg aria-hidden viewBox="0 0 100 100" className="pointer-events-none absolute inset-0 size-full -rotate-90">
      {track && <circle {...circle} stroke="var(--border)" />}
      {progress !== undefined && progress > 0 && (
        <circle
          {...circle}
          stroke="var(--foreground)"
          strokeLinecap="round"
          pathLength="100"
          strokeDasharray={`${Math.min(progress, 1) * 100} 100`}
        />
      )}
    </svg>
  );
}

/** A disc with its content, and the progress line around it. */
export function Ring({ progress, className, children }: { progress?: number; className: string; children: ReactNode }) {
  return (
    <span aria-hidden className={`relative grid shrink-0 place-items-center rounded-full p-2xs ${className}`}>
      <Arc progress={progress} track />
      {/* Own text colour: on the selected chip the inherited one is the primary foreground, dark on this dark disc. */}
      <span className="grid size-full place-items-center rounded-full bg-background text-foreground">{children}</span>
    </span>
  );
}

/** Runs a module's activity hook in a component of its own and reports the result up; null when it unmounts. */
function Probe({
  id,
  useActivity,
  report,
}: {
  id: string;
  useActivity: ModuleActivityHook;
  report: (id: string, activity: ModuleActivity | null) => void;
}) {
  // Not named `use`: the React Compiler treats that name as React's `use` and may skip the call, which breaks hook order.
  const activity = useActivity();
  const key = JSON.stringify(activity);
  useEffect(() => {
    report(id, activity);
    // The serialised value is the dependency: a hook may return a fresh object on every render.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [id, key, report]);
  useEffect(() => () => report(id, null), [id, report]);
  return null;
}

function useItems(reported: Record<string, ModuleActivity | null>) {
  const trpc = useTRPC();
  const registry = useQuery(trpc.registry.list.queryOptions());
  const cancel = useMutation(trpc.jobs.cancel.mutationOptions({ meta: { inlineError: true } }));
  const timer = usePomodoro();
  const runningJobs = useJobs().filter((job) => job.status === 'running');
  const jobs = runningJobs.filter(
    (job) => !Object.values(reported).some((activity) => activity?.jobAction === job.action),
  );
  const media = useMedia();
  const now = useNow(jobs.length > 0 ? 'clock' : null);
  const items: Item[] = [];
  if (timer.state && timer.phase !== 'idle') {
    items.push({
      id: 'pomodoro',
      title: m.pomodoro_title(),
      summary: `${timer.phaseLabel.toLowerCase()}, ${timer.time}`,
      detail: m.pomodoro_activity({ phase: timer.phaseLabel, time: timer.time }),
      progress: timer.progress,
      clock: timer.time,
      phase: timer.phaseLabel,
      icon: <TimerIcon className={iconClass} aria-hidden />,
      href: '/desk',
      below: (
        <div className="flex gap-xs pt-xs">
          <RegistryButton label={timer.primaryLabel} action={() => timer.act(timer.primaryAction)} />
          <RegistryButton secondary label={m.pomodoro_skip()} action={() => timer.skip()} />
          <RegistryButton secondary label={m.pomodoro_stop()} action={() => timer.stop()} />
        </div>
      ),
    });
  }
  const jobLabel = (action: string) => registry.data?.find((entry) => entry.path === action)?.label ?? action;
  const elapsed = (startedAt: number) =>
    m.activity_job_elapsed({ time: time(Math.max(0, Math.floor((now - startedAt) / 1000))) });
  const cancelJob = (jobId: string) => (
    <HoldButton
      label={m.jobs_cancel_hold()}
      idle={m.jobs_cancel()}
      done={m.jobs_cancelled()}
      onConfirm={() => cancel.mutateAsync({ jobId, confirmed: true })}
    />
  );
  // Owner, 2026-12-03: several running jobs share one chip that opens their list, as the C1 boards drew it.
  if (jobs.length > 1) {
    const count = m.activity_jobs_count({ count: jobs.length });
    items.push({
      id: 'jobs',
      title: count,
      summary: count,
      detail: '',
      count: jobs.length,
      icon: <TerminalIcon className={iconClass} aria-hidden />,
      href: '/desk/system?tab=jobs',
      below: (
        <ul className="flex min-w-0 flex-1 gap-lg">
          {jobs.map((job) => (
            <li key={job.id} className="flex min-w-0 items-center gap-sm">
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-label font-semibold">{jobLabel(job.action)}</span>
                <span className="text-caption text-muted-foreground">{elapsed(job.startedAt)}</span>
              </span>
              {cancelJob(job.id)}
            </li>
          ))}
        </ul>
      ),
    });
  } else {
    for (const job of jobs) {
      items.push({
        id: `job-${job.id}`,
        title: jobLabel(job.action),
        summary: m.activity_jobs_count({ count: 1 }),
        detail: elapsed(job.startedAt),
        icon: <TerminalIcon className={iconClass} aria-hidden />,
        href: '/desk/system?tab=jobs',
        controls: cancelJob(job.id),
      });
    }
  }
  const track = media.state;
  if (
    track &&
    !/^(chromium|firefox|brave)([.-]|$)/i.test(track.playerName ?? '') &&
    (track.status === 'Playing' || track.status === 'Paused')
  ) {
    const length = track.lengthMs ? Math.floor(track.lengthMs / 1000) : 0;
    const position = Math.floor((track.positionMs ?? 0) / 1000);
    items.push({
      id: 'music',
      title: track.title || m.media_nothing_playing(),
      summary: track.title,
      detail: length
        ? m.activity_track({ artist: track.artist, position: time(position), length: time(length) })
        : track.artist,
      progress: length ? Math.min(1, position / length) : undefined,
      lead: <Cover className="size-touch shrink-0 rounded-full" />,
      icon: <MusicNoteIcon className={iconClass} aria-hidden />,
      href: '/desk/media',
      controls: (
        <div className="flex gap-xs">
          <RegistryButton
            iconOnly
            label={media.playing ? m.media_action_pause() : m.media_action_play()}
            action={() => media.playPause.mutateAsync()}
            disabled={media.disabled}
            icon={<PlaybackIcon />}
          />
          <RegistryButton
            iconOnly
            secondary
            label={m.media_next()}
            action={() => media.next.mutateAsync()}
            disabled={media.disabled}
            icon={<SkipForwardIcon className={iconClass} aria-hidden />}
          />
        </div>
      ),
    });
  }
  for (const [id, activity] of Object.entries(reported)) {
    if (!activity) continue;
    const job = runningJobs.find((entry) => entry.action === activity.jobAction);
    items.push({
      id,
      title: activity.label,
      summary: activity.label,
      detail: activity.detail,
      progress: activity.progress,
      icon: <TerminalIcon className={iconClass} aria-hidden />,
      href: activity.href,
      controls: job && (
        <HoldButton
          label={m.jobs_cancel_hold()}
          idle={m.jobs_cancel()}
          done={m.jobs_cancelled()}
          onConfirm={() => cancel.mutateAsync({ jobId: job.id, confirmed: true })}
        />
      ),
    });
  }
  return items;
}

/** Module hooks stay mounted independently of the selected dock card. */
export function useDockItems() {
  const uis = useLiveModuleUIs();
  const hooks = uis.flatMap((ui) =>
    [ui.activities ?? []].flat().map((hook, index) => ({ hook, id: `${ui.name}-${index}` })),
  );
  const [reported, setReported] = useState<Record<string, ModuleActivity | null>>({});
  const report = useCallback((id: string, activity: ModuleActivity | null) => {
    setReported((previous) =>
      JSON.stringify(previous[id] ?? null) === JSON.stringify(activity) ? previous : { ...previous, [id]: activity },
    );
  }, []);
  const items = useItems(reported).toSorted((a, b) => Number(b.id === 'music') - Number(a.id === 'music'));
  return { items, probes: hooks.map(({ hook, id }) => <Probe key={id} id={id} useActivity={hook} report={report} />) };
}
