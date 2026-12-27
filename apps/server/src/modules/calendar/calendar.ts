import { randomUUID } from 'node:crypto';
import { and, asc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { notifyDataChange } from '../../core/data-changes.ts';
import type { Db } from '../../db/index.ts';
import {
  calendarEventPeople,
  calendarEvents,
  calendarPeople,
  calendarSeries,
  calendarSeriesSkips,
} from '../../db/schema.ts';
import type { CalendarCapability, LinkedChange } from '../../core/capabilities.ts';
import { expandSeries, keyDay, ruleKind, type RuleKind, type Series, type SeriesDay } from './series.ts';
import { isDay } from '../notes/notes.ts';

export type CalendarEvent = {
  id: string;
  title: string;
  day: string;
  start: string | null;
  end: string | null;
  kind: 'event' | 'shift';
  person: string | null;
  place: string | null;
  /** `owner`, or the name of the person whose calendar holds the event. */
  whose: string;
  source: string;
  seriesId: string | null;
  seriesDay: string | null;
  series: Series | null;
};
type Fields = {
  title: string;
  day: string;
  start?: string | null | undefined;
  end?: string | null | undefined;
  kind?: 'event' | 'shift' | undefined;
  person?: string | null | undefined;
  place?: string | null | undefined;
};

export type PersonFlags = Partial<
  Record<'showCalendar' | 'showToday' | 'showDeck' | 'showOverview', boolean | undefined>
>;

/** Whose events a read returns: the owner's, every calendar, or a list of names (`owner` stands for the owner's). */
export type Who = 'owner' | 'all' | string[];

export const OWNER = 'owner';
export const MAX_RANGE_DAYS = 400;

export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** True when the event has no end, or ends after it starts (an end with no start is refused by the router). */
export const endsAfterStart = (start: string | null | undefined, end: string | null | undefined) =>
  !end || (!!start && end > start);

export { isDay };
export const MAX_PARTICIPANTS = 20;

export const KIND_RULE =
  'An event ends after it starts; a shift needs a person, a start and an end (an end not after the start means the next day)';
/** The rules of a kind on a whole row: a shift needs its person and both times, an event ends after it starts. */
export const fitsKind = (row: {
  kind: 'event' | 'shift';
  person?: string | null | undefined;
  start?: string | null | undefined;
  end?: string | null | undefined;
}) => (row.kind === 'shift' ? !!row.person && !!row.start && !!row.end : endsAfterStart(row.start, row.end));

/** One received shift; both times null is a rest day. Two entries with the same day are a split shift. */
export type ReceivedShift = { day: string; start: string | null; end: string | null };
export const MAX_RECEIVED_DAYS = 14;

/** Rest on every day of a span, both ends included, but the `except` ones. */
export type RestSpan = { from: string; to: string; except?: string[] | undefined };

/** The received days with the span written out; a day that has its own entry keeps it. */
export function withRest(days: readonly ReceivedShift[], rest?: RestSpan): ReceivedShift[] {
  if (!rest) return [...days];
  const taken = new Set([...days.map(({ day }) => day), ...(rest.except ?? [])]);
  // One day over the limit is enough to refuse the span, however far it goes.
  const last = Math.min(daysBetween(rest.from, rest.to), taken.size + MAX_RECEIVED_DAYS);
  const span = Array.from({ length: Math.max(0, last + 1) }, (_, index) =>
    new Date(Date.parse(`${rest.from}T00:00:00Z`) + index * 86_400_000).toISOString().slice(0, 10),
  );
  return [...days, ...span.filter((day) => !taken.has(day)).map((day) => ({ day, start: null, end: null }))];
}

function groupByDay(shifts: readonly ReceivedShift[]) {
  const byDay = new Map<string, ReceivedShift[]>();
  for (const shift of shifts) byDay.set(shift.day, [...(byDay.get(shift.day) ?? []), shift]);
  return byDay;
}

/** Null when the days can be saved, else what is wrong with them. */
export function receivedShiftsProblem(days: readonly ReceivedShift[]): string | null {
  const byDay = groupByDay(days);
  if (byDay.size === 0) return 'No day to save';
  if (byDay.size > MAX_RECEIVED_DAYS) return `At most ${MAX_RECEIVED_DAYS} days`;
  for (const entries of byDay.values()) {
    if (entries.some(({ start, end }) => (start === null) !== (end === null)))
      return 'A shift has a start and an end; a rest day has neither';
    if (entries.length > 1 && entries.some(({ start }) => start === null))
      return 'A day is either a rest day or has shifts';
    if (new Set(entries.map(({ start, end }) => `${start}-${end}`)).size < entries.length)
      return 'The same shift is there twice';
  }
  return null;
}

const sameTimes = (a: Pick<ReceivedShift, 'start' | 'end'>, b: Pick<ReceivedShift, 'start' | 'end'>) =>
  a.start === b.start && a.end === b.end;

export type SeriesFields = Omit<Series, 'id' | 'source'>;
export const MAX_CYCLE_DAYS = 28;

export function createCalendar(
  db: Db,
  now: () => Date = () => new Date(),
  /** Told after `update` and `setRemoved` touched an event that carries a `source_ref`. */
  changed?: (change: LinkedChange) => void,
) {
  function announce(id: string) {
    const row = changed ? existing(id) : undefined;
    if (row?.sourceRef)
      changed?.({
        ref: row.sourceRef,
        title: row.title,
        day: row.day,
        start: row.start,
        end: row.end,
        removed: row.removedAt !== null,
      });
  }
  function existing(id: string) {
    const row = db.select().from(calendarEvents).where(eq(calendarEvents.id, id)).get();
    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown event' });
    return row;
  }

  function existingSeries(id: string) {
    const row = db.select().from(calendarSeries).where(eq(calendarSeries.id, id)).get();
    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown series' });
    return row;
  }

  const names = () =>
    new Map(
      db
        .select()
        .from(calendarPeople)
        .all()
        .map((row) => [row.id, row.name]),
    );

  /** The calendar of a person by name, case-insensitive, created when new; null stays the owner's. */
  function personId(name: string | null | undefined, store: Pick<Db, 'select' | 'insert'> = db) {
    const trimmed = name?.trim();
    if (!trimmed) return null;
    if (trimmed.toLowerCase() === OWNER)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'owner is not a person name' });
    const found = store
      .select({ id: calendarPeople.id })
      .from(calendarPeople)
      .where(sql`lower(${calendarPeople.name}) = lower(${trimmed})`)
      .get();
    if (found) return found.id;
    const id = randomUUID();
    store.insert(calendarPeople).values({ id, name: trimmed, createdAt: now() }).run();
    return id;
  }

  /** Takes one occurrence out of its series, with the edit that may stand in its place. */
  function skipOccurrence(store: Pick<Db, 'delete' | 'insert'>, seriesId: string, day: string) {
    store
      .delete(calendarEvents)
      .where(and(eq(calendarEvents.seriesId, seriesId), eq(calendarEvents.seriesDay, day)))
      .run();
    store.insert(calendarSeriesSkips).values({ seriesId, day }).onConflictDoNothing().run();
  }

  function participantNames(kind: string, people: readonly string[]) {
    const byKey = new Map<string, string>();
    for (const raw of people) {
      const trimmed = raw.trim();
      const key = trimmed.toLowerCase();
      if (!trimmed || key === OWNER)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'owner is not a person name' });
      if (!byKey.has(key)) byKey.set(key, trimmed);
    }
    if (kind === 'shift' && byKey.size > 0)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'A shift cannot have participants' });
    return [...byKey.values()];
  }
  function unknownNames(names: readonly string[]) {
    const known = new Set(
      db
        .select({ name: calendarPeople.name })
        .from(calendarPeople)
        .all()
        .map(({ name }) => name.toLowerCase()),
    );
    return names.filter((name) => !known.has(name.toLowerCase()));
  }
  return {
    /** People who hold at least one event or series (removed ones included, so Annulla keeps their flags), by name. */
    people() {
      return db
        .select({
          id: calendarPeople.id,
          name: calendarPeople.name,
          tint: calendarPeople.tint,
          showCalendar: calendarPeople.showCalendar,
          showToday: calendarPeople.showToday,
          showDeck: calendarPeople.showDeck,
          showOverview: calendarPeople.showOverview,
        })
        .from(calendarPeople)
        .where(
          sql`exists (select 1 from ${calendarEvents} where ${calendarEvents.personId} = ${calendarPeople.id}) or exists (select 1 from ${calendarSeries} where ${calendarSeries.personId} = ${calendarPeople.id})`,
        )
        .orderBy(sql`lower(${calendarPeople.name})`)
        .all();
    },
    /** Every person known to the calendar, by name. */
    contacts() {
      return db
        .select({ id: calendarPeople.id, name: calendarPeople.name })
        .from(calendarPeople)
        .orderBy(sql`lower(${calendarPeople.name})`)
        .all();
    },
    ensurePerson(name: string) {
      const id = personId(name);
      const row = id ? db.select().from(calendarPeople).where(eq(calendarPeople.id, id)).get() : undefined;
      if (!row) throw new TRPCError({ code: 'BAD_REQUEST', message: 'A person needs a name' });
      return { id: row.id, name: row.name };
    },
    renamePerson(id: string, name: string) {
      const trimmed = name.trim();
      if (!trimmed || trimmed.toLowerCase() === OWNER)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Not a person name' });
      const taken = db
        .select({ id: calendarPeople.id })
        .from(calendarPeople)
        .where(sql`lower(${calendarPeople.name}) = lower(${trimmed})`)
        .get();
      if (taken && taken.id !== id) throw new TRPCError({ code: 'CONFLICT', message: 'Name already taken' });
      const renamed = db.update(calendarPeople).set({ name: trimmed }).where(eq(calendarPeople.id, id)).run();
      if (renamed.changes === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown person' });
    },
    /** Non-removed events with this person among the participants, newest first. */
    eventsWith(id: string) {
      const rows = db
        .select({
          id: calendarEvents.id,
          title: calendarEvents.title,
          day: calendarEvents.day,
          start: calendarEvents.start,
          end: calendarEvents.end,
          place: calendarEvents.place,
        })
        .from(calendarEventPeople)
        .innerJoin(calendarEvents, eq(calendarEvents.id, calendarEventPeople.eventId))
        .where(and(eq(calendarEventPeople.personId, id), isNull(calendarEvents.removedAt)))
        .orderBy(sql`${calendarEvents.day} desc`, sql`${calendarEvents.start} desc`)
        .all();
      const [last, first] = [rows[0]?.day, rows.at(-1)?.day];
      if (!first || !last) return [];
      const people = new Map(this.withPeople(first, last).map((entry) => [entry.eventId, entry.people]));
      return rows.map((row) => ({ ...row, people: people.get(row.id) ?? [] }));
    },
    /** Participants of non-removed events in `[from, to]`, in the order stored by the owner. */
    withPeople(from: string, to: string) {
      const rows = db
        .select({
          eventId: calendarEventPeople.eventId,
          title: calendarEvents.title,
          day: calendarEvents.day,
          start: calendarEvents.start,
          id: calendarPeople.id,
          name: calendarPeople.name,
        })
        .from(calendarEventPeople)
        .innerJoin(calendarEvents, eq(calendarEvents.id, calendarEventPeople.eventId))
        .innerJoin(calendarPeople, eq(calendarPeople.id, calendarEventPeople.personId))
        .where(and(isNull(calendarEvents.removedAt), gte(calendarEvents.day, from), lte(calendarEvents.day, to)))
        .orderBy(asc(calendarEventPeople.eventId), asc(calendarEventPeople.position))
        .all();
      const byEvent = new Map<
        string,
        { eventId: string; title: string; day: string; start: string | null; people: { id: string; name: string }[] }
      >();
      for (const { eventId, title, day, start, id, name } of rows) {
        const event = byEvent.get(eventId) ?? { eventId, title, day, start, people: [] };
        event.people.push({ id, name });
        byEvent.set(eventId, event);
      }
      return [...byEvent.values()];
    },
    /** Replaces the participants of an event in one transaction; validates every name before writing or creating anyone. */
    setWith(id: string, people: string[]) {
      const unique = participantNames(existing(id).kind, people);
      db.transaction((tx) => {
        tx.delete(calendarEventPeople).where(eq(calendarEventPeople.eventId, id)).run();
        unique.forEach((name, position) => {
          const resolved = personId(name, tx);
          if (resolved) tx.insert(calendarEventPeople).values({ eventId: id, personId: resolved, position }).run();
        });
      });
    },
    /** Adds participants and keeps the ones already there; `newPeople` are the names Hub did not know. */
    addPeople(id: string, people: string[]) {
      const row = existing(id);
      const present = this.withPeople(row.day, row.day).find((entry) => entry.eventId === id)?.people ?? [];
      const all = participantNames(row.kind, [...present.map(({ name }) => name), ...people]);
      if (all.length > MAX_PARTICIPANTS)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `At most ${MAX_PARTICIPANTS} participants` });
      const newPeople = unknownNames(all);
      this.setWith(id, all);
      return { id, newPeople };
    },
    /** Changes only the flags that are sent. */
    updatePerson(id: string, flags: PersonFlags) {
      if (!db.select({ id: calendarPeople.id }).from(calendarPeople).where(eq(calendarPeople.id, id)).get())
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown person' });
      if (Object.keys(flags).length) db.update(calendarPeople).set(flags).where(eq(calendarPeople.id, id)).run();
    },
    /** Stored events and bounded virtual occurrences of the chosen calendars, sorted by day and time. */
    range(from: string, to: string, who: Who): CalendarEvent[] {
      const people = names();
      const wanted = Array.isArray(who) ? new Set(who.map((name) => name.trim().toLowerCase())) : null;
      const keep = (id: string | null) =>
        who === 'all' ||
        (wanted ? wanted.has(id === null ? OWNER : (people.get(id) ?? '').toLowerCase()) : id === null);
      const allSeries = db
        .select()
        .from(calendarSeries)
        // No date filter: an edited occurrence moved past its series' range still names that series.
        .where(isNull(calendarSeries.removedAt))
        .all();
      const live = allSeries.map((row) => toSeries(row, people));
      const seriesById = new Map(live.map((series) => [series.id, series]));
      const owners = new Map(allSeries.map((row) => [row.id, row.personId]));
      const skipsById = new Map<string, string[]>();
      if (live.length > 0) {
        const rows = db
          .select()
          .from(calendarSeriesSkips)
          .where(
            inArray(
              calendarSeriesSkips.seriesId,
              live.map((series) => series.id),
            ),
          )
          .all();
        for (const row of rows) {
          const days = skipsById.get(row.seriesId) ?? [];
          days.push(row.day);
          skipsById.set(row.seriesId, days);
        }
      }
      const events: CalendarEvent[] = db
        .select()
        .from(calendarEvents)
        .where(and(isNull(calendarEvents.removedAt), gte(calendarEvents.day, from), lte(calendarEvents.day, to)))
        .orderBy(asc(calendarEvents.day), asc(calendarEvents.start), asc(calendarEvents.createdAt))
        .all()
        .filter((row) => keep(row.personId))
        .map(({ id, title, day, start, end, kind, personId: owner, place, source, seriesId, seriesDay }) => {
          const series = seriesId === null ? null : (seriesById.get(seriesId) ?? null);
          const person = owner === null ? null : (people.get(owner) ?? null);
          return {
            id,
            title,
            day,
            start,
            end,
            kind: kind === 'shift' ? 'shift' : 'event',
            person,
            place,
            whose: person ?? OWNER,
            source,
            seriesId: series?.id ?? null,
            seriesDay: series ? seriesDay : null,
            series,
          };
        });
      const expanded = live
        .filter((series) => keep(owners.get(series.id) ?? null))
        .flatMap((series) =>
          expandSeries(series, from, to, skipsById.get(series.id) ?? []).map((event) => ({
            ...event,
            place: null,
            whose: event.person ?? OWNER,
            series,
          })),
        );
      return [...events, ...expanded].toSorted(
        (a, b) => a.day.localeCompare(b.day) || (a.start ?? '').localeCompare(b.start ?? ''),
      );
    },
    addSeries(input: SeriesFields, source: string) {
      const id = randomUUID();
      const at = now();
      const { person, ...rest } = input;
      db.insert(calendarSeries)
        .values({ ...rest, personId: personId(person), id, source, createdAt: at, updatedAt: at })
        .run();
      return { id };
    },
    updateSeries(id: string, input: Partial<SeriesFields>) {
      const row = existingSeries(id);
      const merged = { ...toSeries(row, names()), ...input };
      validateSeries(merged);
      const { person, ...rest } = input;
      db.update(calendarSeries)
        .set({ ...rest, ...(person === undefined ? {} : { personId: personId(person) }), updatedAt: now() })
        .where(eq(calendarSeries.id, id))
        .run();
    },
    setSeriesRemoved(id: string, removed: boolean) {
      existingSeries(id);
      db.update(calendarSeries)
        .set({ removedAt: removed ? now() : null, updatedAt: now() })
        .where(eq(calendarSeries.id, id))
        .run();
    },
    editOccurrence(seriesId: string, day: string, fields: Fields | null) {
      const row = existingSeries(seriesId);
      const series = toSeries(row, names());
      if (!expandSeries(series, keyDay(day), keyDay(day), []).some((event) => event.seriesDay === day))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Day is not an occurrence of this series' });
      if (
        fields &&
        !fitsKind({
          ...fields,
          kind: fields.kind ?? series.kind,
          person: fields.person === undefined ? series.person : fields.person,
        })
      )
        throw new TRPCError({ code: 'BAD_REQUEST', message: KIND_RULE });
      db.transaction((tx) => {
        skipOccurrence(tx, seriesId, day);
        if (fields) {
          const kind = fields.kind ?? series.kind;
          const at = now();
          const owner = fields.person === undefined ? row.personId : personId(fields.person);
          tx.insert(calendarEvents)
            .values({
              id: randomUUID(),
              title: fields.title,
              day: fields.day,
              start: fields.start ?? null,
              end: fields.end ?? null,
              kind,
              personId: owner,
              place: fields.place ?? null,
              source: series.source,
              seriesId,
              seriesDay: day,
              createdAt: at,
              updatedAt: at,
            })
            .run();
        }
      });
    },
    /** The shifts a person has now on each received day: `present` are already as received, `usual` are not. */
    receivedShifts(person: string, days: readonly ReceivedShift[]) {
      return [...groupByDay(days)].map(([day, received]) => {
        const current = this.range(day, day, [person.trim()]).filter((event) => event.kind === 'shift');
        const [present, usual] = [true, false].map((same) =>
          current.filter((event) => received.some((entry) => sameTimes(entry, event)) === same),
        );
        return { day, received, present: present ?? [], usual: usual ?? [] };
      });
    },
    /** What `addShifts` would find on each day; writes nothing. */
    previewShifts(person: string, days: readonly ReceivedShift[]) {
      const times = ({ start, end }: CalendarEvent) => ({ start, end });
      return this.receivedShifts(person, days).map(({ day, present, usual }) => ({
        day,
        usual: usual.map(times),
        present: present.map(times),
      }));
    },
    /** Saves the shifts a person sent, all the days or none. The weekly rule never changes, only the days named. */
    addShifts(
      {
        person,
        rest,
        replace,
        ...input
      }: { person: string; days: ReceivedShift[]; rest?: RestSpan | undefined; replace: boolean },
      source: string,
    ) {
      const days = withRest(input.days, rest);
      const problem = receivedShiftsProblem(days);
      if (problem) throw new TRPCError({ code: 'BAD_REQUEST', message: problem });
      db.transaction((tx) => {
        const owner = personId(person, tx);
        const at = now();
        for (const { day, received, present, usual } of this.receivedShifts(person, days)) {
          const rest = received.every(({ start }) => start === null);
          const leaving = replace || rest ? usual : [];
          for (const event of leaving) {
            if (event.seriesId && event.seriesDay) skipOccurrence(tx, event.seriesId, event.seriesDay);
            else tx.update(calendarEvents).set({ removedAt: at }).where(eq(calendarEvents.id, event.id)).run();
          }
          const added = received.filter((entry) => entry.start && !present.some((event) => sameTimes(entry, event)));
          // Linked to the occurrence it replaces, so the calendar page can bring the usual shift back.
          const replaced = leaving.filter((event) => event.seriesId);
          added.forEach(({ start, end }, index) => {
            tx.insert(calendarEvents)
              .values({
                id: randomUUID(),
                title: leaving[0]?.title ?? 'Turno',
                day,
                start,
                end,
                kind: 'shift',
                personId: owner,
                source,
                seriesId: replaced[index]?.seriesId ?? null,
                seriesDay: replaced[index]?.seriesDay ?? null,
                createdAt: at,
                updatedAt: at,
              })
              .run();
          });
        }
      });
    },
    restoreOccurrence(seriesId: string, day: string) {
      existingSeries(seriesId);
      db.transaction((tx) => {
        tx.delete(calendarEvents)
          .where(and(eq(calendarEvents.seriesId, seriesId), eq(calendarEvents.seriesDay, day)))
          .run();
        tx.delete(calendarSeriesSkips)
          .where(and(eq(calendarSeriesSkips.seriesId, seriesId), eq(calendarSeriesSkips.day, day)))
          .run();
      });
    },
    add(input: Fields & { with?: string[] }, source: string) {
      const people = participantNames(input.kind ?? 'event', input.with ?? []);
      const newPeople = unknownNames(people);
      const at = now();
      const id = randomUUID();
      db.insert(calendarEvents)
        .values({
          id,
          title: input.title,
          day: input.day,
          start: input.start ?? null,
          end: input.end ?? null,
          kind: input.kind ?? 'event',
          personId: personId(input.person),
          place: input.place ?? null,
          source,
          createdAt: at,
          updatedAt: at,
        })
        .run();
      if (people.length === 0) return { id };
      this.setWith(id, people);
      return { id, newPeople };
    },
    update(id: string, input: Fields) {
      const row = existing(id);
      // A missing kind keeps the stored one, and the event keeps its calendar unless a person (or null: the owner) is sent.
      const kind = input.kind ?? (row.kind === 'shift' ? 'shift' : 'event');
      const person =
        input.person === undefined ? (row.personId ? (names().get(row.personId) ?? null) : null) : input.person;
      // Left out means unchanged, null clears. An end goes with its start: a new start with no end drops the old one.
      // A change of kind starts from no times: a shift may end the next day, an event may not.
      const start = input.start === undefined ? (kind === row.kind ? row.start : null) : input.start;
      const end = input.end === undefined ? (start === row.start ? row.end : null) : input.end;
      if (!fitsKind({ kind, person, start, end })) throw new TRPCError({ code: 'BAD_REQUEST', message: KIND_RULE });
      db.update(calendarEvents)
        .set({
          title: input.title,
          day: input.day,
          start,
          end,
          kind,
          personId: input.person === undefined ? row.personId : personId(input.person),
          place: kind === 'shift' ? null : input.place === undefined ? row.place : input.place,
          updatedAt: now(),
        })
        .where(eq(calendarEvents.id, id))
        .run();
      // A shift has no participants, and its card would not show the ones left behind.
      if (kind === 'shift') db.delete(calendarEventPeople).where(eq(calendarEventPeople.eventId, id)).run();
      announce(id);
    },
    setRemoved(id: string, removed: boolean) {
      existing(id);
      db.update(calendarEvents)
        .set({ removedAt: removed ? now() : null })
        .where(eq(calendarEvents.id, id))
        .run();
      announce(id);
    },
  };
}

export type CalendarStore = ReturnType<typeof createCalendar>;

function toSeries(row: typeof calendarSeries.$inferSelect, people: Map<string, string>): Series {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind === 'shift' ? 'shift' : 'event',
    person: row.personId ? (people.get(row.personId) ?? null) : null,
    days: row.days,
    every: row.every,
    fromDay: row.fromDay,
    untilDay: row.untilDay,
    source: row.source,
  };
}

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
/** Minutes from midnight of the start day; an end not after the start runs into the next day. */
function span(day: { start: string | null; end: string | null }): [number, number] | null {
  if (!day.start) return null;
  const start = minutes(day.start);
  if (!day.end) return [start, start + 1];
  const end = minutes(day.end);
  return [start, end > start ? end : end + 1440];
}

/** The slot of a day under its kind (what makes two entries pairs of the same day), or null when it does not fit. */
function ruleSlot(kind: RuleKind, { weekday, offset, month, monthDay }: SeriesDay, every: number): number | null {
  const within = (value: number | undefined, min: number, max: number) =>
    value !== undefined && value >= min && value <= max ? value : null;
  const none = (...values: (number | undefined)[]) => values.every((value) => value === undefined);
  switch (kind) {
    case 'weekly':
      return none(offset, month, monthDay) ? within(weekday, 1, 7) : null;
    case 'cycle':
      return none(weekday, month, monthDay) ? within(offset, 0, every - 1) : null;
    case 'monthly':
      return none(weekday, offset, month) ? within(monthDay, 1, 31) : null;
    case 'yearly': {
      const inYear = within(month, 1, 12);
      if (inYear === null || !none(weekday, offset)) return null;
      // 2024 is a leap year, so 29 February is accepted and 30 February or 31 April are not.
      const valid = within(monthDay, 1, new Date(Date.UTC(2024, inYear, 0)).getUTCDate());
      return valid === null ? null : inYear * 100 + valid;
    }
  }
}

const SLOT_RULE: Record<RuleKind, string> = {
  weekly: 'A weekly series needs a weekday 1 to 7 on each day',
  cycle: 'A cycle needs an offset from 0 to every-1 on each day',
  monthly: 'A monthly series needs a monthDay 1 to 31 on each entry',
  yearly: 'A yearly series needs a month and a monthDay that exist in it on each entry',
};

export function validateSeries(series: SeriesFields) {
  const every = series.every ?? null;
  const kind = ruleKind(series);
  if (
    (series.untilDay && series.untilDay < series.fromDay) ||
    !series.days.length ||
    series.days.some((day) => !fitsKind({ ...day, kind: series.kind, person: series.person }))
  )
    throw new TRPCError({ code: 'BAD_REQUEST', message: KIND_RULE });
  if (every !== null && kind !== 'cycle')
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'every is only for a cycle of days' });
  if (every !== null && (!Number.isInteger(every) || every < 2 || every > MAX_CYCLE_DAYS))
    throw new TRPCError({ code: 'BAD_REQUEST', message: `A cycle repeats every 2 to ${MAX_CYCLE_DAYS} days` });
  const slots = new Map<number, { start: string | null; end: string | null }[]>();
  for (const day of series.days) {
    const slot = ruleSlot(kind, day, every ?? 0);
    if (slot === null) throw new TRPCError({ code: 'BAD_REQUEST', message: SLOT_RULE[kind] });
    slots.set(slot, [...(slots.get(slot) ?? []), day]);
  }
  if ((kind === 'monthly' || kind === 'yearly') && slots.size > 1)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'A monthly or yearly series has one day: all entries share it',
    });
  for (const pairs of slots.values()) {
    const spans = pairs.map(span);
    const overlap = spans.some((a, i) => spans.some((b, j) => j > i && (!a || !b || (a[0] < b[1] && b[0] < a[1]))));
    if (overlap)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Time pairs on the same day must have times and not overlap',
      });
  }
}

/** One calendar store whose linked-event changes reach the listeners of its capability. */
export function createLinkedCalendar(db: Db, now: () => Date = () => new Date()) {
  const listeners = new Set<{ prefix: string; listener: (change: LinkedChange) => void }>();
  const calendar = createCalendar(db, now, (change) => {
    for (const entry of listeners) if (change.ref.startsWith(entry.prefix)) entry.listener(change);
  });
  return { calendar, capability: createCalendarCapability(db, calendar, listeners, now) };
}

export function createCalendarCapability(
  db: Db,
  calendar: CalendarStore,
  listeners: Set<{ prefix: string; listener: (change: LinkedChange) => void }> = new Set(),
  now: () => Date = () => new Date(),
): CalendarCapability {
  const linkedRow = (ref: string) => db.select().from(calendarEvents).where(eq(calendarEvents.sourceRef, ref)).get();
  // Another module's action writes here, so the change is announced under its own name too.
  const wrote = () => notifyDataChange(db, 'calendar.linked');
  return {
    onLinkedChange(prefix, listener) {
      const entry = { prefix, listener };
      listeners.add(entry);
      return () => listeners.delete(entry);
    },
    upsertLinked(ref, fields) {
      const row = linkedRow(ref);
      if (!row) {
        const { id } = calendar.add(fields, ref.split(':')[0] ?? ref);
        db.update(calendarEvents).set({ sourceRef: ref }).where(eq(calendarEvents.id, id)).run();
        wrote();
        return;
      }
      const same =
        row.removedAt === null &&
        row.title === fields.title &&
        row.day === fields.day &&
        row.start === fields.start &&
        row.end === fields.end;
      if (same) return;
      db.update(calendarEvents)
        .set({ ...fields, removedAt: null, updatedAt: now() })
        .where(eq(calendarEvents.id, row.id))
        .run();
      wrote();
    },
    ensureLinked(ref, fields, adoptTitleIncludes) {
      if (linkedRow(ref)) return;
      const needle = adoptTitleIncludes?.trim().toLowerCase();
      const hand = needle
        ? db
            .select()
            .from(calendarEvents)
            .where(
              and(
                eq(calendarEvents.day, fields.day),
                eq(calendarEvents.kind, 'event'),
                isNull(calendarEvents.personId),
                isNull(calendarEvents.removedAt),
                isNull(calendarEvents.sourceRef),
              ),
            )
            .all()
            .find((row) => row.start === fields.start && row.title.toLowerCase().includes(needle))
        : undefined;
      if (hand) db.update(calendarEvents).set({ sourceRef: ref }).where(eq(calendarEvents.id, hand.id)).run();
      else this.upsertLinked(ref, fields);
    },
    removeLinked(ref) {
      const { changes } = db.delete(calendarEvents).where(eq(calendarEvents.sourceRef, ref)).run();
      if (changes) wrote();
    },
    ownerAllDayEvents(from, to) {
      return calendar
        .range(from, to, 'owner')
        .filter((event) => event.start === null && event.kind === 'event')
        .map((event) => ({ day: event.day, title: event.title }));
    },
    ownerTimedEvents(from, to) {
      return calendar
        .range(from, to, 'owner')
        .filter((event): event is CalendarEvent & { start: string } => event.start !== null && event.kind === 'event')
        .map((event) => ({ day: event.day, start: event.start, end: event.end, title: event.title }));
    },
  };
}
