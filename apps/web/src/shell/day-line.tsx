import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Badge } from '../components/ui/badge.tsx';
import { Popover } from '../components/ui/popover.tsx';
import { useLiveModuleUIs } from '../lib/enabled-modules.ts';
import { localDay } from '../lib/day.ts';
import { useContributions } from '../modules/calendar/contributions.tsx';
import { useEvents } from '../modules/calendar/use-calendar.tsx';
import { entriesByDay, isOther } from '../modules/calendar/days.ts';
import { useNow } from '../lib/use-now.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { DAY_MAX_TRACKS, dayPosition, packPills, type DayPillPlacement } from './day-line-math.ts';

type Report = { summary?: string | null };
const date = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long' });
const time = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });

export function DaySummary({ actions }: { actions?: ReactNode }) {
  const now = useNow('clock');
  const trpc = useTRPC();
  const queries = useQueryClient();
  const sessions = useQuery(trpc.pomodoro.today.queryOptions());
  useSubscription({
    ...trpc.pomodoro.onState.subscriptionOptions(),
    onData: () => void queries.invalidateQueries({ queryKey: trpc.pomodoro.today.queryKey() }),
  });
  const modules = useLiveModuleUIs();
  const [reported, setReported] = useState<Record<string, Report>>({});
  const report = useCallback((id: string, value: Report | null) => {
    setReported((old) => {
      if (JSON.stringify(old[id] ?? null) === JSON.stringify(value)) return old;
      const next = { ...old };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  }, []);
  const summaries = modules.filter((module) => module.daySummary);
  const reports = summaries.map((module) => reported[`${module.name}-summary`]).filter((entry) => entry !== undefined);
  const blocks = sessions.data ?? [];
  const totalMinutes = Math.round(
    blocks.reduce((sum, session) => sum + session.endedAt - session.startedAt, 0) / 60000,
  );
  return (
    <>
      {summaries.map(
        (module) =>
          module.daySummary && (
            <SummaryProbe
              key={module.name}
              id={`${module.name}-summary`}
              useSummary={module.daySummary}
              report={report}
            />
          ),
      )}
      <span className="pl-md text-label text-muted-foreground">{date.format(now)}</span>
      <div className="ml-auto flex min-w-0 items-center gap-sm">
        <span className="truncate text-caption text-muted-foreground">
          {[
            m.day_focus_summary({ count: blocks.length, minutes: totalMinutes }),
            ...reports.map((entry) => entry.summary).filter(Boolean),
          ].join(' · ')}
        </span>
        {actions}
      </div>
    </>
  );
}

type DayLineItem = {
  id: string;
  startAt: number;
  startPos: number;
  spanFraction: number;
  past: boolean;
  short: string;
  displayTitle: string;
  person: string | null;
  full: string;
};

type DayLineLayout = {
  bandWidth: number;
  gap: number;
  moreWidth: number;
  placements: DayPillPlacement[];
};

const EMPTY_LAYOUT: DayLineLayout = { bandWidth: 0, gap: 6, moreWidth: 0, placements: [] };

export function DayLine() {
  const now = useNow('clock');
  const day = localDay(new Date(now));
  const range = { from: day, to: day };
  const events = useEvents(range, 'overview');
  const contributions = useContributions(range);
  const entries = (entriesByDay(events.data ?? [], contributions.items).get(day) ?? []).filter((entry) => entry.time);
  const items: DayLineItem[] = entries
    .map((entry) => {
      const startAt = new Date(`${day}T${entry.time}:00`).getTime();
      const hasEnd = Boolean(entry.own?.end);
      const endsNextDay = Boolean(entry.own?.end && entry.own.end <= (entry.time ?? ''));
      const endAt =
        entry.own?.end && entry.own.end > (entry.time ?? '')
          ? new Date(`${day}T${entry.own.end}:00`).getTime()
          : entry.own?.end
            ? new Date(`${day}T24:00:00`).getTime()
            : startAt;
      const past = endAt < now;
      const short = time.format(startAt);
      const displayTitle = entry.kind === 'shift' && entry.own ? entry.own.title : entry.title;
      const person = isOther(entry) ? entry.own.whose : null;
      const full = person ? `${short} ${displayTitle} · ${person}` : `${short} ${displayTitle}`;
      const startPos = dayPosition(startAt, now);
      const endPos = hasEnd ? (endsNextDay ? 1 : dayPosition(endAt, now)) : startPos;
      return {
        id: entry.id,
        startAt,
        startPos,
        spanFraction: Math.max(0, endPos - startPos),
        past,
        short,
        displayTitle,
        person,
        full,
      };
    })
    .toSorted((a, b) => a.startAt - b.startAt);
  const ruler = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<DayLineLayout>(EMPTY_LAYOUT);
  const measureKey = JSON.stringify([
    day,
    items.map(({ id, startAt, spanFraction, full, past }) => [id, startAt, spanFraction, full, past]),
  ]);
  useLayoutEffect(() => {
    const element = ruler.current;
    if (!element) return;
    const measure = () => {
      const bandWidth = element.clientWidth;
      if (bandWidth <= 0) return;
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const gap = rem * 0.375;
      const fullEls = element.querySelectorAll<HTMLElement>('[data-pill-full]');
      const compactEls = element.querySelectorAll<HTMLElement>('[data-pill-compact]');
      const moreEl = element.querySelector<HTMLElement>('[data-pill-more]');
      const measured = items.map((item, index) => {
        const fullWidth = fullEls[index]?.getBoundingClientRect().width ?? 0;
        const compactWidth = compactEls[index]?.getBoundingClientRect().width ?? 0;
        return {
          x: item.startPos * bandWidth,
          width: item.spanFraction > 0 ? Math.max(fullWidth, item.spanFraction * bandWidth) : fullWidth,
          compactWidth,
          past: item.past,
        };
      });
      setLayout({
        bandWidth,
        gap,
        moreWidth: moreEl?.getBoundingClientRect().width ?? 0,
        placements: packPills(bandWidth, measured, { gap }),
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const node of element.querySelectorAll<HTMLElement>('[data-pill-full], [data-pill-compact], [data-pill-more]'))
      observer.observe(node);
    measure();
    return () => observer.disconnect();
    // The serialised value changes whenever the rendered entries or their past state change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measureKey]);
  const trpc = useTRPC();
  const queries = useQueryClient();
  const sessions = useQuery(trpc.pomodoro.today.queryOptions());
  useSubscription({
    ...trpc.pomodoro.onState.subscriptionOptions(),
    onData: () => void queries.invalidateQueries({ queryKey: trpc.pomodoro.today.queryKey() }),
  });
  const blocks = sessions.data ?? [];
  const placements = layout.placements.length === items.length ? layout.placements : [];
  const tracks = Math.max(1, ...placements.map((placement) => (placement.hidden ? 0 : placement.track + 1)));
  const hiddenItems = items.filter((_, index) => placements[index]?.hidden);
  const lastTrackEnd = placements.reduce((max, placement) => {
    if (placement.hidden || placement.track !== DAY_MAX_TRACKS - 1) return max;
    return Math.max(max, placement.x + placement.width);
  }, 0);
  const moreX = Math.min(
    lastTrackEnd > 0 ? lastTrackEnd + layout.gap : 0,
    Math.max(0, layout.bandWidth - layout.moreWidth),
  );
  const nowPercent = dayPosition(now) * 100;
  return (
    <section aria-label={m.day_line()} className="flex min-w-0 flex-col gap-sm">
      {contributions.sources}
      <div className="day-line">
        <div
          ref={ruler}
          className="day-ruler"
          data-day-ruler
          style={{ height: `calc(${tracks} * (var(--day-track) + var(--day-gap)) + var(--day-gap))` }}
        >
          {blocks.map((session) => (
            <span
              key={`${session.startedAt}-${session.endedAt}`}
              data-day-block
              className="day-block"
              style={{
                left: `${dayPosition(session.startedAt, now) * 100}%`,
                width: `${Math.max(0, dayPosition(session.endedAt, now) - dayPosition(session.startedAt, now)) * 100}%`,
              }}
            />
          ))}
          {items.map((item) => (
            <span key={`measure-${item.id}`} aria-hidden className="contents">
              <span data-pill-full className="day-pill day-pill-measure text-label">
                {item.full}
              </span>
              <span data-pill-compact className="day-pill day-pill-measure text-label">
                {item.short}
              </span>
            </span>
          ))}
          {items.length > DAY_MAX_TRACKS && (
            <span aria-hidden data-pill-more className="day-pill day-pill-measure text-label">
              {m.day_line_more({ count: items.length - DAY_MAX_TRACKS })}
            </span>
          )}
          {items.map((item, index) => {
            const placement = placements[index];
            if (!placement || placement.hidden) return null;
            const fillWidth =
              !item.past && item.spanFraction > 0 ? Math.min(item.spanFraction * layout.bandWidth, placement.width) : 0;
            return (
              <span
                key={item.id}
                data-day-event
                data-past={item.past ? '' : undefined}
                aria-label={item.full}
                title={item.full}
                className="day-pill text-label"
                style={{
                  left: placement.x,
                  top: `calc(var(--day-gap) + ${placement.track} * (var(--day-track) + var(--day-gap)))`,
                  width: placement.width,
                }}
              >
                {fillWidth > 0 && <span className="day-pill-fill" style={{ width: fillWidth }} />}
                <span className="relative truncate">{item.past ? item.short : item.full}</span>
              </span>
            );
          })}
          {hiddenItems.length > 0 && (
            <span
              className="day-more-anchor"
              style={{
                left: moreX,
                top: `calc(var(--day-gap) + ${DAY_MAX_TRACKS - 1} * (var(--day-track) + var(--day-gap)))`,
              }}
            >
              <Popover
                label={m.day_line_more_label()}
                side="bottom"
                align="start"
                size="md"
                trigger={
                  <button
                    type="button"
                    data-day-more
                    className="day-pill day-more text-label focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {m.day_line_more({ count: hiddenItems.length })}
                  </button>
                }
              >
                <div className="flex flex-col gap-xs">
                  {hiddenItems.map((item) => (
                    <div key={item.id} className="flex items-center gap-sm">
                      <span className="shrink-0 text-figure text-muted-foreground">{item.short}</span>
                      <span className="min-w-0 truncate text-label text-foreground">{item.displayTitle}</span>
                      {item.person && (
                        <Badge outline size="sm" className="shrink-0">
                          {item.person}
                        </Badge>
                      )}
                    </div>
                  ))}
                </div>
              </Popover>
            </span>
          )}
        </div>
        <span data-day-now className="day-now" style={{ left: `${nowPercent}%` }} />
        <span
          data-day-now-pill
          aria-hidden
          className="day-now-pill text-figure"
          style={{ left: `clamp(2rem, ${nowPercent}%, calc(100% - 2rem))` }}
        >
          {time.format(now)}
        </span>
      </div>
      <div aria-hidden className="flex justify-between text-figure text-muted-foreground">
        {Array.from({ length: 10 }, (_, i) => (
          <span key={i}>{String(6 + i * 2).padStart(2, '0')}</span>
        ))}
      </div>
    </section>
  );
}

function SummaryProbe({
  id,
  useSummary,
  report,
}: {
  id: string;
  useSummary: () => string | null;
  report: (id: string, value: Report | null) => void;
}) {
  // oxlint-disable-next-line react/hooks -- key={module.name} binds each instance to one fixed module hook.
  const summary = useSummary();
  useEffect(() => {
    report(id, { summary });
  }, [id, summary, report]);
  useEffect(() => () => report(id, null), [id, report]);
  return null;
}
