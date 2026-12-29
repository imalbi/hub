import { CalendarBlankIcon, SparkleIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { AppRouter } from '@hub/server';
import type { inferRouterOutputs } from '@trpc/server';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { moduleUIs } from '../lib/modules.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { moduleLabel } from '../settings/module-label.ts';
import { canReplyFromRow, groupInboxByWriter, type WriterThreadGroup } from './inbox-groups.ts';
import { InboxReplies } from './inbox-replies.tsx';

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

export type InboxViewProps = {
  items: readonly InboxItem[];
  unreadByWriter?: Readonly<Record<string, number>>;
  isLoading?: boolean;
  onSelectWriter: (writer: string) => void;
  specialists?: readonly InboxSpecialistInfo[];
  insetBottom?: boolean;
};

/** One row per inbox writer, newest first, then the specialists that can be asked and have not written yet. */
export function InboxView({
  items,
  unreadByWriter,
  isLoading = false,
  onSelectWriter,
  specialists = [],
  insetBottom = false,
}: InboxViewProps) {
  const trpc = useTRPC();
  const [now] = useState(() => new Date());
  const [answeredIds, setAnsweredIds] = useState<ReadonlySet<number>>(() => new Set());
  const [statusMessage, setStatusMessage] = useState('');
  const openButtonsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const markWriterRead = useMutation(trpc.inbox.markWriterRead.mutationOptions());

  const padClass = insetBottom ? '-mx-md px-md' : 'px-md';

  if (isLoading && items.length === 0) {
    return (
      <div className={`flex flex-1 flex-col gap-md pt-md ${padClass}`} aria-busy="true" aria-label={m.inbox_loading()}>
        <div className="h-14 animate-pulse rounded-md bg-muted" />
        <div className="h-14 animate-pulse rounded-md bg-muted" />
      </div>
    );
  }

  const groups = groupInboxByWriter(items, unreadByWriter);
  // A specialist may never write first: without a row nobody could find who to ask.
  const silent = specialists.filter((s) => s.chat && !groups.some((group) => group.writer === s.name));

  if (groups.length === 0 && silent.length === 0) {
    return (
      <div className={`flex flex-1 items-center justify-center py-lg ${padClass}`}>
        <EmptyState scene="inbox" title={m.inbox_empty_title()} description={m.inbox_empty_description()} />
      </div>
    );
  }

  function openWriter(group: WriterThreadGroup<InboxItem>) {
    if (group.unread > 0) markWriterRead.mutate({ writer: group.writer });
    onSelectWriter(group.writer);
  }

  function markAnswered(itemId: number) {
    setAnsweredIds((prev) => {
      if (prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.add(itemId);
      return next;
    });
  }

  function clearAnswered(itemId: number) {
    setAnsweredIds((prev) => {
      if (!prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.delete(itemId);
      return next;
    });
  }

  return (
    <div
      className={
        insetBottom
          ? '-mx-md flex min-h-0 flex-1 flex-col overflow-y-auto px-md pb-phone-clear'
          : 'flex min-h-0 flex-1 [scrollbar-gutter:stable] flex-col overflow-y-auto px-md'
      }
    >
      {groups.map((group) => {
        const label = writerDisplayName(group.writer, specialists);
        const timeLabel = formatRowTime(new Date(group.latest.createdAt), now);
        const snippet = group.latest.summary || group.latest.title;
        const showReplies =
          canReplyFromRow(group.latest) || (answeredIds.has(group.latest.id) && group.latest.outcome !== null);
        return (
          <div key={group.writer} className={showReplies ? 'inbox-row inbox-row-quick' : 'inbox-row'}>
            <button
              ref={(el) => {
                if (el) openButtonsRef.current.set(group.writer, el);
                else openButtonsRef.current.delete(group.writer);
              }}
              data-inbox-open={group.writer}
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
            {showReplies ? (
              <fieldset
                className="inbox-quick m-0 min-w-0 border-0"
                aria-label={m.inbox_replies_label({ writer: label })}
              >
                <InboxReplies
                  item={group.latest}
                  writerLabel={label}
                  onReplyStart={markAnswered}
                  onReplyError={clearAnswered}
                  onUndone={clearAnswered}
                  onStatus={setStatusMessage}
                  onFocusFallback={() => openButtonsRef.current.get(group.writer)?.focus()}
                />
              </fieldset>
            ) : null}
          </div>
        );
      })}
      {silent.map(({ name, description }) => {
        const label = writerDisplayName(name, specialists);
        return (
          <div key={name} className="inbox-row">
            <button
              data-inbox-open={name}
              type="button"
              className="inbox-th"
              aria-label={`${label}, ${description}`}
              onClick={() => onSelectWriter(name)}
            >
              <div className="inbox-av" aria-hidden="true">
                <WriterAvatar writer={name} size={18} />
              </div>
              <div className="inbox-bd">
                <span className="inbox-nm">{label}</span>
                <span className="inbox-tx">{description}</span>
              </div>
            </button>
          </div>
        );
      })}
      <output className="sr-only">{statusMessage}</output>
    </div>
  );
}
