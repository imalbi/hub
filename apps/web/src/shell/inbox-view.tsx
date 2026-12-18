import { CalendarBlankIcon, SparkleIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import type { AppRouter } from '@hub/server';
import type { inferRouterOutputs } from '@trpc/server';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { moduleUIs } from '../lib/modules.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { moduleLabel } from '../settings/module-label.ts';

export type InboxItem = inferRouterOutputs<AppRouter>['inbox']['list'][number];
export type InboxSpecialistInfo = inferRouterOutputs<AppRouter>['inbox']['state']['specialists'][number];

const timeFormatter = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });
const dateFormatter = new Intl.DateTimeFormat('it-IT', { day: '2-digit', month: '2-digit' });

function isSameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function formatRowTime(date: Date, now: Date): string {
  if (isSameLocalDay(date, now)) return timeFormatter.format(date);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameLocalDay(date, yesterday)) return m.inbox_yesterday();
  return dateFormatter.format(date);
}

/** Maps an inbox writer slug to its Italian display name; a specialist's own label wins over the module label. */
export function writerDisplayName(writer: string, specialists: readonly InboxSpecialistInfo[] = []): string {
  const declared = specialists.find((s) => s.name === writer)?.label;
  if (declared && declared !== writer) return declared;
  const widgetLabel = moduleUIs
    .find((u) => u.name === writer)
    ?.widgets?.find((w) => w.id === writer)
    ?.label();
  if (widgetLabel) return widgetLabel;
  return moduleLabel(writer);
}

/** Circular icon avatar shown beside each inbox thread and thread header. */
export function WriterAvatar({ writer, size = 18 }: { writer: string; size?: number }) {
  // A module writer shows its own rail icon, so the shell names no module.
  const ZoneIcon = moduleUIs.find((u) => u.name === writer)?.zone?.icon;
  if (ZoneIcon) return <ZoneIcon size={size} weight="duotone" aria-hidden="true" />;
  if (writer === 'calendar') return <CalendarBlankIcon size={size} weight="duotone" aria-hidden="true" />;
  return <SparkleIcon size={size} weight="duotone" aria-hidden="true" />;
}

export type WriterThreadGroup = {
  writer: string;
  latest: InboxItem;
  latestMs: number;
  unread: number;
};

/** Groups flat inbox items into one thread summary per writer sorted newest item first. */
export function groupInboxByWriter(items: readonly InboxItem[]): WriterThreadGroup[] {
  const byWriter = new Map<string, { latest: InboxItem; latestMs: number; unread: number }>();
  for (const item of items) {
    const ms = new Date(item.createdAt).getTime();
    const existing = byWriter.get(item.writer);
    const isUnread = item.readAt === null;
    if (!existing) {
      byWriter.set(item.writer, { latest: item, latestMs: ms, unread: isUnread ? 1 : 0 });
      continue;
    }
    if (isUnread) existing.unread += 1;
    if (ms > existing.latestMs || (ms === existing.latestMs && item.id > existing.latest.id)) {
      existing.latest = item;
      existing.latestMs = ms;
    }
  }
  return [...byWriter.entries()]
    .map(([writer, entry]) => ({ writer, ...entry }))
    .toSorted((a, b) => b.latestMs - a.latestMs || b.latest.id - a.latest.id);
}

export type InboxViewProps = {
  items: readonly InboxItem[];
  isLoading?: boolean;
  onSelectWriter: (writer: string) => void;
  specialists?: readonly InboxSpecialistInfo[];
  insetBottom?: boolean;
};

/** Renders one row per inbox writer ordered newest-first, with unread badge and latest snippet. */
export function InboxView({
  items,
  isLoading = false,
  onSelectWriter,
  specialists = [],
  insetBottom = false,
}: InboxViewProps) {
  const trpc = useTRPC();
  const [now] = useState(() => new Date());
  const markWriterRead = useMutation(trpc.inbox.markWriterRead.mutationOptions());

  if (isLoading && items.length === 0) {
    return (
      <div className="flex flex-1 flex-col gap-md pt-md" aria-busy="true" aria-label={m.inbox_loading()}>
        <div className="h-14 animate-pulse rounded-md bg-muted" />
        <div className="h-14 animate-pulse rounded-md bg-muted" />
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center py-lg">
        <EmptyState scene="inbox" title={m.inbox_empty_title()} description={m.inbox_empty_description()} />
      </div>
    );
  }

  const groups = groupInboxByWriter(items);

  function openWriter(group: WriterThreadGroup) {
    if (group.unread > 0) markWriterRead.mutate({ writer: group.writer });
    onSelectWriter(group.writer);
  }

  return (
    <div
      className={
        insetBottom
          ? 'flex min-h-0 flex-1 flex-col overflow-y-auto pb-phone-clear'
          : 'flex min-h-0 flex-1 flex-col overflow-y-auto'
      }
    >
      {groups.map((group) => {
        const label = writerDisplayName(group.writer, specialists);
        const timeLabel = formatRowTime(new Date(group.latest.createdAt), now);
        const snippet = group.latest.summary || group.latest.title;
        return (
          <button
            key={group.writer}
            type="button"
            className="inbox-th"
            aria-label={`${label}, ${snippet}`}
            onClick={() => openWriter(group)}
          >
            <div className="inbox-av" aria-hidden="true">
              <WriterAvatar writer={group.writer} size={18} />
            </div>
            <div className="inbox-bd">
              <div className="inbox-top">
                <span className="inbox-nm">{label}</span>
                <time className="inbox-tm" dateTime={group.latest.createdAt}>
                  {timeLabel}
                </time>
              </div>
              <div className="inbox-ls">
                <span className="inbox-tx" data-unread={group.unread > 0 ? 'true' : undefined}>
                  {snippet}
                </span>
                {group.unread > 0 ? (
                  <span
                    className="inbox-ct"
                    aria-label={
                      group.unread === 1 ? m.inbox_unread_one() : m.inbox_unread_many({ count: String(group.unread) })
                    }
                  >
                    {group.unread}
                  </span>
                ) : null}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
