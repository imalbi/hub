import type { FastifyBaseLogger } from 'fastify';
import type { CalendarStore } from '../modules/calendar/calendar.ts';
import type { CoreConfig } from './config-schema.ts';
import { localDay } from './day.ts';
import type { InboxWriter } from './inbox.ts';

export const SECRETARY_INTERVAL_MS = 60_000;

function localOccurrenceMs(day: string, time: string): number | null {
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dayMatch || !timeMatch) return null;
  const year = Number(dayMatch[1]);
  const month = Number(dayMatch[2]);
  const date = Number(dayMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const parsed = new Date(year, month - 1, date, hour, minute, 0, 0);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== date ||
    parsed.getHours() !== hour ||
    parsed.getMinutes() !== minute
  ) {
    return null;
  }
  return parsed.getTime();
}

function formatTitle(minutesLeft: number, title: string): string {
  return minutesLeft === 1 ? `Tra 1 minuto: ${title}` : `Tra ${minutesLeft} minuti: ${title}`;
}

function formatSummary(title: string, start: string, end: string | null): string {
  return end ? `${title}, dalle ${start} alle ${end}` : `${title}, alle ${start}`;
}

export function createCalendarSecretary({
  calendar,
  inbox,
  config,
  log,
  now = () => new Date(),
  intervalMs = SECRETARY_INTERVAL_MS,
}: {
  calendar: Pick<CalendarStore, 'range'>;
  inbox: InboxWriter;
  config: CoreConfig['secretary'];
  log: Pick<FastifyBaseLogger, 'warn'>;
  now?: () => Date;
  intervalMs?: number;
}) {
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  function tick(): number {
    if (closed || !config.enabled) return 0;
    const at = now();
    const nowMs = at.getTime();
    const leadMs = config.leadMinutes * 60_000;
    const horizon = new Date(nowMs + leadMs);
    // A relative's events are reference only: the secretary reminds the owner of the owner's calendar.
    const occurrences = calendar.range(localDay(at), localDay(horizon), 'owner');
    let written = 0;
    for (const event of occurrences) {
      if (event.kind !== 'event' || !event.start) continue;
      const startMs = localOccurrenceMs(event.day, event.start);
      if (startMs === null) continue;
      const remainingMs = startMs - nowMs;
      if (remainingMs <= 0 || remainingMs > leadMs) continue;
      const minutesLeft = Math.max(1, Math.round(remainingMs / 60_000));
      const inserted = inbox.write({
        writer: 'calendar',
        title: formatTitle(minutesLeft, event.title),
        summary: formatSummary(event.title, event.start, event.end),
        link: '/desk/calendar',
        dedupeKey: `${event.id}:${event.day}:${event.start}`,
      });
      if (inserted) written++;
    }
    return written;
  }

  function safeTick(): void {
    try {
      tick();
    } catch (error) {
      log.warn({ err: error }, 'Calendar secretary tick failed');
    }
  }

  function start(): void {
    if (closed || timer || !config.enabled) return;
    safeTick();
    timer = setInterval(safeTick, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function close(): void {
    closed = true;
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
  }

  return { tick, start, close };
}
