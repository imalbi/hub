import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { agentOrLoopbackProcedure, loopbackProcedure, protectedProcedure, router } from '../../core/trpc.ts';
import {
  daysBetween,
  fitsKind,
  isDay,
  KIND_RULE,
  MAX_PARTICIPANTS,
  receivedShiftsProblem,
  MAX_RANGE_DAYS,
  validateSeries,
  withRest,
  type CalendarStore,
} from './calendar.ts';

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isDay, 'Not a calendar day');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const id = z.string().min(1).max(64);
// `kind` has no default here: an update that leaves it out keeps the stored kind (and person), so the rules of a kind
// are checked on the merged row in the store; an add without it is an event.
const fields = z.object({
  title: z.string().trim().min(1).max(120),
  day,
  start: time.nullish(),
  end: time.nullish().describe('End time HH:MM, only when the request says when it ends'),
  kind: z
    .enum(['event', 'shift'])
    .optional()
    .describe(
      'event (default) or shift, a work shift of a person: it needs a person, a start and an end, and an end not after the start means the next day; an update without it keeps the kind',
    ),
  person: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .nullish()
    .describe(
      "Whose calendar the event is on, 1 to 60 characters: the name of a relative, created if new; leave it out for the owner's own event. A shift needs it. An update without it keeps the calendar, null moves it to the owner",
    ),
  place: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .nullish()
    .describe(
      'Optional place of the event, one line of free text, 1 to 120 characters; an update without it keeps it, null clears it',
    ),
});
const participants = z.array(z.string().trim().min(1).max(60)).max(MAX_PARTICIPANTS);
const daySpan = z
  .object({ from: day, to: day })
  .refine((value) => value.from <= value.to, 'from is after to')
  .refine((value) => daysBetween(value.from, value.to) <= MAX_RANGE_DAYS, 'Range cannot exceed 400 days');
const range = daySpan.extend({
  who: z
    .union([z.enum(['owner', 'all']), z.array(z.string().trim().min(1).max(60)).min(1).max(10)])
    .default('owner')
    .describe(
      'Whose calendars to read: owner (default, the owner\'s own agenda), all, or a list of names such as ["Elsa"]; the word owner in a list stands for the owner',
    ),
});

const seriesFields = z.object({
  title: z.string().trim().min(1).max(120),
  kind: z.enum(['event', 'shift']),
  person: z.string().trim().min(1).max(60).nullable(),
  days: z
    .array(
      z.object({
        weekday: z.number().int().min(1).max(7).optional(),
        offset: z.number().int().min(0).max(27).optional(),
        monthDay: z.number().int().min(1).max(31).optional(),
        month: z.number().int().min(1).max(12).optional(),
        start: time.nullable(),
        end: time.nullable(),
      }),
    )
    .min(1)
    .max(120)
    .describe(
      'One entry per time pair. Weekly (no every): weekday 1 (Monday) to 7; the same weekday twice is a second pair that day (a split shift). Cycle (every set): offset 0 to every-1, day 0 being fromDay; give the same offset again for a second pair; days with no entry are rest days. Monthly: monthDay 1 to 31 and nothing else, such as [{"monthDay": 5, "start": null, "end": null}] for "ogni 5 del mese". Yearly: month 1 to 12 and monthDay, such as month 3 and monthDay 3 for "ogni anno il 3 marzo". A month without that day takes its last day',
    ),
  every: z
    .number()
    .int()
    .min(2)
    .max(28)
    .nullish()
    .describe(
      'Omit for a weekly, monthly or yearly series. 2 to 28 makes a cycle of that many days counted from fromDay, such as 6 for "4 days of work and 2 of rest": offsets 0 to 3 get times, 4 and 5 are rest',
    ),
  fromDay: day.describe('First day the series may happen; today when the request does not say'),
  untilDay: day.nullable(),
});
// A day, or `YYYY-MM-DD:n` for the second and later time pair of that day (the `seriesDay` of an occurrence).
const occurrenceDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(:\d{1,2})?$/)
  .refine((value) => isDay(value.slice(0, 10)), 'Not a calendar day');
const occurrence = z.object({ seriesId: id, day: occurrenceDay });

const receivedShift = z.object({
  day,
  start: time.nullable().describe('Start time HH:MM, null on a rest day'),
  end: time.nullable().describe('End time HH:MM, null on a rest day'),
});
const received = z.object({
  person: z.string().trim().min(1).max(60).describe('Who works those shifts, as the message names them'),
  days: z
    .array(receivedShift)
    .max(28)
    .default([])
    .describe(
      'One entry per shift; two entries with the same day are a split shift. A single rest day ("venerdì riposo") is an entry with null times',
    ),
  rest: z
    .object({
      from: day.describe('First rest day; tomorrow when the message only says until when'),
      to: day.describe('Last rest day'),
      except: z.array(day).max(28).optional().describe('Days of the span on which the person does work'),
    })
    .optional()
    .describe('Several days in a row without work, given as a period'),
});
const checkDays = ({ days, rest }: z.output<typeof received>, ctx: z.RefinementCtx) => {
  const problem = receivedShiftsProblem(withRest(days, rest));
  if (problem) ctx.addIssue({ code: 'custom', message: problem, path: ['days'] });
};

/** Shifts of the same person that cover every day of the waiting card: both could not be true. */
function sameShifts(old: unknown, next: unknown): boolean {
  const [a, b] = [received.safeParse(old).data, received.safeParse(next).data];
  if (!a || !b || a.person.toLowerCase() !== b.person.toLowerCase()) return false;
  const days = new Set(withRest(b.days, b.rest).map((shift) => shift.day));
  return withRest(a.days, a.rest).every((shift) => days.has(shift.day));
}

export function createCalendarRouter(store: CalendarStore) {
  // Reading is open to a paired phone; writing is for the PC and for agents, like the other modules' actions.
  // The relatives' calendars are settings for the owner's desk: no agent, assistant or paired deck.
  const owner = loopbackProcedure.meta({ pageOnly: true }).use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN' });
    return next();
  });
  return router({
    people: owner.query(() => store.people()),
    contacts: owner.query(() => store.contacts()),
    // Owner, 2026-12-22: agents and the assistant read and add participants. The deck stays out: `range` carries none.
    withPeople: agentOrLoopbackProcedure
      .meta({
        label: 'Con chi',
        description:
          'Read who the owner is with ("Con chi") on the events between two local dates (from and to, YYYY-MM-DD, inclusive); only events with someone on them',
        assistantRead: true,
      })
      .input(daySpan)
      .query(({ input }) => store.withPeople(input.from, input.to)),
    addPeople: agentOrLoopbackProcedure
      .meta({
        propose: true,
        label: 'Aggiungi a "Con chi"',
        description:
          'Add people to an existing event by its id, keeping the ones already there. Names as the owner says them; newPeople in the answer lists names Hub did not know, so check them for typos',
      })
      .input(z.object({ id, people: participants.min(1) }))
      .mutation(({ input }) => store.addPeople(input.id, input.people)),
    setWith: owner
      .meta({
        label: 'Partecipanti evento',
        description: 'Replace the people linked to an event',
      })
      .input(z.object({ id, people: participants }))
      .mutation(({ input }) => store.setWith(input.id, input.people)),
    updatePerson: owner
      .meta({
        label: 'Visibilità persona',
        description: "Choose where a relative's calendar shows: the Calendario page, Oggi, the deck and Panoramica",
      })
      .input(
        z.object({
          id,
          showCalendar: z.boolean().optional(),
          showToday: z.boolean().optional(),
          showDeck: z.boolean().optional(),
          showOverview: z.boolean().optional(),
        }),
      )
      .mutation(({ input: { id: personId, ...flags } }) => store.updatePerson(personId, flags)),
    range: protectedProcedure
      .meta({
        label: 'Calendario e turni',
        description:
          'Read calendar events and family work shifts between two local dates (from and to, YYYY-MM-DD, inclusive). Every row carries whose: owner, or the name of the relative whose calendar holds it (their shifts are only for reference, never the owner\'s commitments). The who input picks the calendars: leave it out for the owner\'s own agenda ("che ho in agenda", today or tomorrow); pass a name list such as ["Elsa"] when the question names a person ("quando lavora Elsa?"); pass ["owner", "Elsa"] or all for a joint question ("siamo liberi sabato?") and answer keeping each one\'s events apart, saying whose each is.',
        pageOnly: true,
        assistantRead: true,
      })
      .input(range)
      .query(({ input }) => store.range(input.from, input.to, input.who)),
    addSeries: agentOrLoopbackProcedure
      .meta({
        propose: true,
        label: 'Aggiungi serie',
        description:
          'Add a repeating series of events or shifts instead of a single event: "ogni 5 del mese" is monthly, "ogni anno il 3 marzo" (a birthday, a renewal) is yearly. Weekly: one entry per weekday with its times. A cycle such as "4 days of work and 2 of rest": every 6 and an entry with an offset 0 to 3 for each working day, counted from fromDay (the first work day). A day with two time pairs (a split shift) has two entries with the same weekday or offset',
      })
      .input(seriesFields)
      .mutation(({ input, ctx }) => {
        validateSeries(input);
        return store.addSeries(input, ctx.client.kind === 'agent' ? `agent:${ctx.client.name}` : 'desk');
      }),
    updateSeries: agentOrLoopbackProcedure
      .meta({
        propose: true,
        label: 'Modifica serie',
        description:
          'Change any fields of a series (weekly, cycle, monthly or yearly), affecting its occurrences rather than one event',
      })
      .input(seriesFields.partial().extend({ id }))
      .mutation(({ input: { id: seriesId, ...input } }) => store.updateSeries(seriesId, input)),
    removeSeries: agentOrLoopbackProcedure
      .meta({
        propose: true,
        label: 'Elimina serie',
        description: 'Remove a series while retaining separately edited occurrences as events',
      })
      .input(z.object({ id }))
      .mutation(({ input }) => store.setSeriesRemoved(input.id, true)),
    restoreSeries: agentOrLoopbackProcedure
      .meta({ label: 'Ripristina serie', description: 'Restore a removed series and its generated occurrences' })
      .input(z.object({ id }))
      .mutation(({ input }) => store.setSeriesRemoved(input.id, false)),
    editOccurrence: agentOrLoopbackProcedure
      .meta({
        propose: true,
        label: 'Modifica ricorrenza',
        description:
          'Edit or remove one occurrence of a series without changing the other days; null fields remove that occurrence',
      })
      .input(occurrence.extend({ fields: fields.nullable() }))
      .mutation(({ input }) => store.editOccurrence(input.seriesId, input.day, input.fields)),
    restoreOccurrence: agentOrLoopbackProcedure
      .meta({
        label: 'Ripristina ricorrenza',
        description: 'Restore the rule version of one occurrence of a series, removing its exception',
      })
      .input(occurrence)
      .mutation(({ input }) => store.restoreOccurrence(input.seriesId, input.day)),
    add: agentOrLoopbackProcedure
      .meta({
        propose: true,
        label: 'Aggiungi evento',
        description:
          'Add an event to the calendar: a title (1 to 120 characters), a local day YYYY-MM-DD and optionally a start and an end time HH:MM (the end needs a start and comes after it) and a place (1 to 120 characters). Use it for an appointment the owner mentions; add with (names) for the people the owner is with, person (the name of a relative) only for an event on that relative calendar.',
      })
      .input(
        fields
          .extend({
            with: participants
              .optional()
              .describe(
                'Names of the people the owner is with, such as ["Nives", "Ottone"] for "cena con Nives e Ottone"',
              ),
          })
          .refine((value) => fitsKind({ ...value, kind: value.kind ?? 'event' }), KIND_RULE),
      )
      .mutation(({ input, ctx }) =>
        store.add(input, ctx.client.kind === 'agent' ? `agent:${ctx.client.name}` : 'desk'),
      ),
    addShifts: agentOrLoopbackProcedure
      .meta({
        propose: true,
        supersedes: sameShifts,
        label: 'Turni di una persona',
        description:
          'Save the work shifts of a relative on given days, one or many in a single call: use it when a message says when somebody works or rests ("Nives: domani lavoro dalle 8 alle 15", "lunedì 8-14, mercoledì riposo"), never one calendar.add per day. Every day the message names is an entry in days, a rest day too, with null start and end: "lunedì 8-14, mercoledì riposo" is two entries. "Non lavora fino al 29 (solo 19 e 26)" is one rest span, from tomorrow to the 29th except the 19th and the 26th, with no entry in days: never list the days of a period one by one, never guess times the message does not give. Hub itself finds the usual shift of those days and replaces it; the weekly series does not change. Not for the owner\'s own appointments.',
      })
      .input(
        received
          .extend({
            replace: z
              .boolean()
              .default(true)
              .describe('Leave it out: true replaces the usual shift of those days, false keeps both'),
          })
          .superRefine(checkDays),
      )
      .mutation(({ input, ctx }) =>
        store.addShifts(input, ctx.client.kind === 'agent' ? `agent:${ctx.client.name}` : 'desk'),
      ),
    previewShifts: agentOrLoopbackProcedure
      .meta({
        label: 'Anteprima turni',
        description: 'What addShifts would find on each day: the shifts to replace and the ones already there',
        pageOnly: true,
      })
      .input(received.superRefine(checkDays))
      .query(({ input }) => store.previewShifts(input.person, withRest(input.days, input.rest))),
    update: agentOrLoopbackProcedure
      .meta({
        propose: true,
        label: 'Modifica evento',
        description:
          'Change the title, day, times, place, kind and person of an event or shift by its id; a field left out keeps its value, null clears it',
      })
      .input(fields.and(z.object({ id })))
      .mutation(({ input }) => store.update(input.id, input)),
    remove: agentOrLoopbackProcedure
      .meta({
        propose: true,
        label: 'Elimina evento',
        description: 'Remove an event by its id; restore brings it back',
      })
      .input(z.object({ id }))
      .mutation(({ input }) => store.setRemoved(input.id, true)),
    restore: agentOrLoopbackProcedure
      .meta({ label: 'Ripristina evento', description: 'Bring back an event that was removed, by its id' })
      .input(z.object({ id }))
      .mutation(({ input }) => store.setRemoved(input.id, false)),
  });
}
