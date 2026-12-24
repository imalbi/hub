import { createHash } from 'node:crypto';
import { asc, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/index.ts';
import { calendarEventPeople, calendarEvents, calendarPeople } from '../../db/schema.ts';
import type { ModuleSearchSource, SearchRow } from '../../core/module.ts';

function eventsDigest(db: Db): string {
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
  const hash = createHash('sha256');
  hash.update(JSON.stringify(events ?? {}));
  for (const person of people) hash.update(`|p:${person.id}:${person.name}`);
  for (const link of links) hash.update(`|l:${link.eventId}:${link.personId}`);
  return hash.digest('hex');
}

export function calendarSearchSource(db: Db): ModuleSearchSource {
  return {
    version: () => eventsDigest(db),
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
      return db
        .select({
          id: calendarEvents.id,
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
        .all()
        .map((event) => {
          const ownerPerson = event.personId ? peopleById.get(event.personId) : event.person;
          const participants = linkedByEvent.get(event.id) ?? [];
          const timePart = [event.start, event.end].filter(Boolean).join('-');
          const text = [event.title, event.day, timePart, event.place, ownerPerson, ...participants]
            .filter((part): part is string => typeof part === 'string' && part.length > 0)
            .join(' ');
          return {
            id: event.id,
            title: event.title,
            text,
            day: event.day,
            href: `/desk/calendar?day=${encodeURIComponent(event.day)}`,
          };
        });
    },
  };
}
