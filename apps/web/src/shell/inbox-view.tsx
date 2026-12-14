import { useEffect, useState, type MouseEvent } from 'react';
import { ArrowLeftIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@hub/server';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';

export type InboxItem = inferRouterOutputs<AppRouter>['inbox']['list'][number];

const timeFormatter = new Intl.DateTimeFormat('it-IT', { hour: 'numeric', minute: '2-digit' });
const weekdayFormatter = new Intl.DateTimeFormat('it-IT', { weekday: 'short' });
const dateFormatter = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short' });
const dayHeaderFormatter = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: 'numeric', month: 'short' });

function localDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatWriter(writer: string): string {
  if (writer === 'brief') return m.inbox_writer_brief();
  if (writer === 'calendar') return m.inbox_writer_calendar();
  if (!writer) return '';
  return `${writer.charAt(0).toUpperCase()}${writer.slice(1)}`;
}

function safeInboxLink(link: string | null): string | null {
  if (!link || !link.startsWith('/') || link.startsWith('//')) return null;
  return link;
}

function formatInboxLinkLabel(writer: string, link: string): string {
  if (writer === 'brief' && link === '/desk') return m.inbox_open_brief();
  if (writer === 'calendar' && link === '/desk/calendar') return m.inbox_open_calendar();
  return m.inbox_open_link();
}

function dayRelation(date: Date, now: Date): 'today' | 'yesterday' | 'older' {
  const targetKey = localDayKey(date);
  if (targetKey === localDayKey(now)) return 'today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (targetKey === localDayKey(yesterday)) return 'yesterday';
  return 'older';
}

function formatGroupLabel(date: Date, now: Date): string {
  const relation = dayRelation(date, now);
  if (relation === 'today') return m.inbox_today();
  if (relation === 'yesterday') return m.inbox_yesterday();
  return dayHeaderFormatter.format(date);
}

function formatRowTime(date: Date, now: Date): string {
  const relation = dayRelation(date, now);
  if (relation === 'older') return weekdayFormatter.format(date);
  return timeFormatter.format(date);
}

function formatDetailMeta(writer: string, date: Date, now: Date): string {
  const label = formatWriter(writer);
  const time = timeFormatter.format(date);
  const relation = dayRelation(date, now);
  if (relation === 'today') return m.inbox_meta_today({ writer: label, time });
  if (relation === 'yesterday') return m.inbox_meta_yesterday({ writer: label, time });
  return m.inbox_meta_date({ writer: label, date: dateFormatter.format(date), time });
}

type DayGroup = {
  key: string;
  label: string;
  items: InboxItem[];
};

function groupByDay(items: readonly InboxItem[], now: Date): DayGroup[] {
  const groups: DayGroup[] = [];
  for (const item of items) {
    const createdAt = new Date(item.createdAt);
    const key = localDayKey(createdAt);
    const current = groups[groups.length - 1];
    if (current && current.key === key) {
      current.items.push(item);
    } else {
      groups.push({ key, label: formatGroupLabel(createdAt, now), items: [item] });
    }
  }
  return groups;
}

export type InboxViewProps = {
  items: readonly InboxItem[];
  isLoading?: boolean;
  onNavigate?: () => void;
  insetBottom?: boolean;
};

export function InboxView({ items, isLoading = false, onNavigate, insetBottom = false }: InboxViewProps) {
  const trpc = useTRPC();
  const router = useRouter();
  const markReadMutation = useMutation(trpc.inbox.markRead.mutationOptions());
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const selectedItem = selectedId === null ? null : (items.find((entry) => entry.id === selectedId) ?? null);

  function openItem(item: InboxItem) {
    setSelectedId(item.id);
    if (item.readAt === null) {
      markReadMutation.mutate({ id: item.id });
    }
  }

  function handleLinkClick(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onNavigate?.();
    router.history.push(href);
  }

  if (isLoading && items.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-md py-sm">
        <p className="text-caption text-muted-foreground">{m.chat_loading()}</p>
      </div>
    );
  }

  if (selectedItem) {
    const createdAt = new Date(selectedItem.createdAt);
    const safeLink = safeInboxLink(selectedItem.link);
    return (
      <div
        className={`flex min-h-0 flex-1 flex-col gap-sm overflow-y-auto px-md pt-xs ${insetBottom ? 'pb-phone-clear' : 'pb-xs'}`}
      >
        <button
          type="button"
          onClick={() => setSelectedId(null)}
          className="inline-flex min-h-touch cursor-pointer items-center gap-xs self-start rounded-full pr-sm text-label font-medium text-foreground transition-colors hover:text-muted-foreground focus-visible:outline focus-visible:outline-accent"
        >
          <ArrowLeftIcon aria-hidden="true" className="size-icon-sm" />
          <span>{m.inbox_back()}</span>
        </button>

        <div>
          <p className="text-caption text-muted-foreground">{formatDetailMeta(selectedItem.writer, createdAt, now)}</p>
          <h2 className="mt-2xs text-heading text-foreground">{selectedItem.title}</h2>
        </div>

        <p className="text-body whitespace-pre-wrap text-foreground">{selectedItem.summary}</p>

        {safeLink ? (
          <div className="flex flex-wrap gap-xs">
            <a
              href={safeLink}
              onClick={(event) => handleLinkClick(event, safeLink)}
              className="inline-flex min-h-touch items-center rounded-full border border-border px-md py-xs text-label text-foreground transition-colors hover:bg-muted focus-visible:outline focus-visible:outline-accent"
            >
              {formatInboxLinkLabel(selectedItem.writer, safeLink)}
            </a>
          </div>
        ) : null}

        <p className="text-caption text-muted-foreground">
          {safeLink ? m.inbox_read_only_note() : m.inbox_read_only_note_no_link()}
        </p>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div
        className={`flex min-h-0 flex-1 flex-col justify-center overflow-y-auto px-md pt-xs ${insetBottom ? 'pb-phone-clear' : 'pb-xs'}`}
      >
        <EmptyState scene="inbox" title={m.inbox_empty_title()} description={m.inbox_empty_description()} />
      </div>
    );
  }

  const groups = groupByDay(items, now);

  return (
    <div
      className={`flex min-h-0 flex-1 flex-col gap-sm overflow-y-auto px-md pt-xs ${insetBottom ? 'pb-phone-clear' : 'pb-xs'}`}
    >
      {groups.map((group, groupIndex) => (
        <section key={group.key} aria-label={group.label}>
          <p className={`text-caption text-muted-foreground ${groupIndex === 0 ? 'mt-3xs' : 'mt-xs'}`}>{group.label}</p>
          <div>
            {group.items.map((item) => {
              const unread = item.readAt === null;
              const createdAt = new Date(item.createdAt);
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-label={`${formatWriter(item.writer)}, ${item.title}`}
                  onClick={() => openItem(item)}
                  className="flex w-full cursor-pointer items-start gap-sm border-b border-border px-2xs py-sm text-left transition-colors hover:bg-muted/40 focus-visible:outline focus-visible:outline-accent"
                >
                  <span
                    aria-hidden="true"
                    className={`mt-xs size-xs shrink-0 rounded-full ${unread ? 'bg-primary' : 'bg-transparent'}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center justify-between gap-xs">
                      <span className="text-caption text-muted-foreground">{formatWriter(item.writer)}</span>
                      <span className="text-caption text-muted-foreground tabular-nums">
                        {formatRowTime(createdAt, now)}
                      </span>
                    </span>
                    <span
                      className={`mt-3xs block text-body ${
                        unread ? 'font-medium text-foreground' : 'font-normal text-muted-foreground'
                      }`}
                    >
                      {item.title}
                    </span>
                    <span className="mt-3xs block truncate text-caption text-muted-foreground">{item.summary}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
