import { createHash } from 'node:crypto';
import { asc, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/index.ts';
import {
  calendarEventPeople,
  calendarEvents,
  calendarPeople,
  calendarSeries,
  calendarSeriesSkips,
} from '../../db/schema.ts';
import { localDay } from '../../core/day.ts';
import type { ModuleSearchSource, SearchRow } from '../../core/module.ts';
import { expandSeries, ruleKind } from './series.ts';

// Raise it when `rows` gives something different from the same data: the index on disk outlives a new release and is
// read again only when the version changes.
const ROWS_FORMAT = 1;

// The widest range `expandSeries` walks in one call.
const RANGE_DAYS = 400;

const weekdayName = new Intl.DateTimeFormat('it-IT', { weekday: 'long', timeZone: 'UTC' });
const longDate = new Intl.DateTimeFormat('it-IT', { dateStyle: 'long', timeZone: 'UTC' });
const list = new Intl.ListFormat('it-IT');
const monthName = new Intl.DateTimeFormat('it-IT', { month: 'long', timeZone: 'UTC' });

type SeriesRow = typeof calendarSeries.$inferSelect;

const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: string, days: number) => new Date(utc(day) + days * 86_400_000).toISOString().slice(0, 10);

const onDay = (day: number) => (day === 8 || day === 11 ? `l'${day}` : `il ${day}`);

/** The rule in the words a person would type: "ogni settimana, ogni lunedì e giovedì, fino al 7 giugno 2027". */
function ruleWords(series: SeriesRow): string {
  const words = repeatWords(series);
  return series.untilDay ? `${words}, fino al ${longDate.format(utc(series.untilDay))}` : words;
}

function repeatWords(series: SeriesRow): string {
  const kind = ruleKind(series);
  const { monthDay = 1, month = 1 } = series.days[0] ?? {};
  switch (kind) {
    // Italian elides before 8 and 11: the words are also what the owner reads in the result.
    case 'monthly':
      return `ogni mese, ${onDay(monthDay)}`;
    case 'yearly':
      return `ogni anno, ${onDay(monthDay)} ${monthName.format(Date.UTC(2024, month - 1, 1))}`;
    case 'weekly':
    case 'cycle': {
      const every = series.every ?? 7;
      const weekdays = series.days.map((day) =>
        // 2024-01-01 was a Monday, ISO weekday 1.
        kind === 'cycle' ? addDays(series.fromDay, day.offset ?? 0) : addDays('2024-01-01', (day.weekday ?? 1) - 1),
      );
      const names = list.format(new Set(weekdays.toSorted().map((day) => weekdayName.format(utc(day)))));
      if (every % 7 !== 0) return `ogni ${every} giorni`;
      return every === 7 ? `ogni settimana, ogni ${names}` : `ogni ${every / 7} settimane, ${names}`;
    }
  }
}

/** The next day the series happens from `today`, else the last one; `moved` are its occurrences edited on their own. */
function seriesDay(row: SeriesRow, skips: string[], moved: string[], today: string): string | undefined {
  const series = { ...row, kind: row.kind === 'shift' ? ('shift' as const) : ('event' as const) };
  const from = today > row.fromDay ? today : row.fromDay;
  // A second window: a yearly series whose next occurrence was cancelled is two years away.
  const ahead =
    expandSeries(series, from, addDays(from, RANGE_DAYS), skips)[0]?.day ??
    expandSeries(series, addDays(from, RANGE_DAYS + 1), addDays(from, 2 * RANGE_DAYS), skips)[0]?.day;
  const next = [ahead, ...moved.filter((day) => day >= today)].filter((day) => day !== undefined);
  if (next.length > 0) return next.toSorted()[0];
  const yesterday = addDays(today, -1);
  const end = row.untilDay && row.untilDay < yesterday ? row.untilDay : yesterday;
  return [expandSeries(series, addDays(end, -RANGE_DAYS), end, skips).at(-1)?.day, ...moved]
    .filter((day) => day !== undefined)
    .toSorted()
    .at(-1);
}

const href = (day: string) => `/desk/calendar?day=${encodeURIComponent(day)}`;

function joinText(parts: (string | null | undefined)[]): string {
  return parts.filter((part) => part).join(' ');
}

function calendarDigest(db: Db, today: string): string {
  const events = db
    .select({
      n: sql<number>`count(*)`,
      u: sql<number>`coalesce(max(${calendarEvents.updatedAt}), 0)`,
      rc: sql<number>`count(${calendarEvents.removedAt})`,
      rm: sql<number>`coalesce(max(${calendarEvents.removedAt}), 0)`,
      len: sql<number>`coalesce(sum(length(${calendarEvents.title}) + length(${calendarEvents.day}) + length(coalesce(${calendarEvents.place}, '')) + length(coalesce(${calendarEvents.start}, '')) + length(coalesce(${calendarEvents.end}, '')) + length(coalesce(${calendarEvents.person}, '')) + length(coalesce(${calendarEvents.personId}, ''))), 0)`,
    })
    .from(calendarEvents)
    .get();
  const people = db
    .select({ id: calendarPeople.id, name: calendarPeople.name })
    .from(calendarPeople)
    .orderBy(asc(calendarPeople.id))
    .all();
  const links = db
    .select({ eventId: calendarEventPeople.eventId, personId: calendarEventPeople.personId })
    .from(calendarEventPeople)
    .orderBy(asc(calendarEventPeople.eventId), asc(calendarEventPeople.position), asc(calendarEventPeople.personId))
    .all();
  const series = db.select().from(calendarSeries).orderBy(asc(calendarSeries.id)).all();
  const skips = db
    .select()
    .from(calendarSeriesSkips)
    .orderBy(asc(calendarSeriesSkips.seriesId), asc(calendarSeriesSkips.day))
    .all();
  const hash = createHash('sha256').update(`format:${ROWS_FORMAT}|day:${today}|`);
  hash.update(JSON.stringify([events, series, skips]));
  for (const person of people) hash.update(`|p:${person.id}:${person.name}`);
  for (const link of links) hash.update(`|l:${link.eventId}:${link.personId}`);
  return hash.digest('hex');
}

export function calendarSearchSource(db: Db, now: () => Date = () => new Date()): ModuleSearchSource {
  return {
    version: () => calendarDigest(db, localDay(now())),
    rows(): SearchRow[] {
      const peopleById = new Map(
        db
          .select({ id: calendarPeople.id, name: calendarPeople.name })
          .from(calendarPeople)
          .all()
          .map((person) => [person.id, person.name]),
      );
      const linkedByEvent = new Map<string, string[]>();
      for (const link of db
        .select({
          eventId: calendarEventPeople.eventId,
          personId: calendarEventPeople.personId,
        })
        .from(calendarEventPeople)
        .orderBy(asc(calendarEventPeople.position))
        .all()) {
        const name = peopleById.get(link.personId);
        if (!name) continue;
        const list = linkedByEvent.get(link.eventId);
        if (list) list.push(name);
        else linkedByEvent.set(link.eventId, [name]);
      }
      const events = db
        .select({
          id: calendarEvents.id,
          seriesId: calendarEvents.seriesId,
          title: calendarEvents.title,
          day: calendarEvents.day,
          start: calendarEvents.start,
          end: calendarEvents.end,
          place: calendarEvents.place,
          person: calendarEvents.person,
          personId: calendarEvents.personId,
        })
        .from(calendarEvents)
        .where(isNull(calendarEvents.removedAt))
        .all();
      const rows: SearchRow[] = events.map((event) => {
        const ownerPerson = event.personId ? peopleById.get(event.personId) : event.person;
        const participants = linkedByEvent.get(event.id) ?? [];
        const timePart = [event.start, event.end].filter(Boolean).join('-');
        return {
          id: event.id,
          title: event.title,
          text: joinText([event.title, event.day, timePart, event.place, ownerPerson, ...participants]),
          day: event.day,
          href: href(event.day),
        };
      });

      const today = localDay(now());
      const skips = db.select().from(calendarSeriesSkips).all();
      for (const series of db.select().from(calendarSeries).where(isNull(calendarSeries.removedAt)).all()) {
        const day = seriesDay(
          series,
          skips.filter((skip) => skip.seriesId === series.id).map((skip) => skip.day),
          events.filter((event) => event.seriesId === series.id).map((event) => event.day),
          today,
        );
        const person = series.personId ? peopleById.get(series.personId) : series.person;
        const times = new Set(series.days.map((pair) => [pair.start, pair.end].filter(Boolean).join('-')));
        rows.push({
          id: `series:${series.id}`,
          title: series.title,
          text: joinText([series.title, ...times, person, ruleWords(series)]),
          day: day ?? null,
          href: day ? href(day) : '/desk/calendar',
        });
      }
      return rows;
    },
  };
}
