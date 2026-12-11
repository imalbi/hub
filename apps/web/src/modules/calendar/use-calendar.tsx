import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '../../lib/trpc.ts';
import { visibleEvents, type Where } from './days.ts';

export type Range = { from: string; to: string };

/** Every calendar's events in the range, cut to the people the owner shows in this view (Impostazioni > Calendario). */
export function useEvents(range: Range, where: Where = 'calendar') {
  const trpc = useTRPC();
  const people = useQuery(trpc.calendar.people.queryOptions());
  return useQuery(
    trpc.calendar.range.queryOptions(
      { ...range, who: 'all' },
      { select: (events) => visibleEvents(events, people.data, where) },
    ),
  );
}

export function useCalendarPeople() {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const people = useQuery(trpc.calendar.people.queryOptions());
  const update = useMutation(
    // Returned, so a Switch waits for the fresh list before it settles.
    trpc.calendar.updatePerson.mutationOptions({
      onSuccess: () => cache.invalidateQueries({ queryKey: trpc.calendar.people.queryKey() }),
    }),
  );
  return { people, update };
}

export function useEventActions() {
  const trpc = useTRPC();
  const cache = useQueryClient();
  // The prefix of every range query: a change on any day may sit in the month shown, in Oggi or in a neighbour.
  // A new name on an event adds a person, so the list is refreshed with the ranges.
  const refresh = () =>
    Promise.all([
      cache.invalidateQueries({ queryKey: trpc.calendar.range.queryKey() }),
      cache.invalidateQueries({ queryKey: trpc.calendar.people.queryKey() }),
    ]);
  const options = { onSuccess: refresh };
  return {
    addSeries: useMutation(trpc.calendar.addSeries.mutationOptions(options)),
    updateSeries: useMutation(trpc.calendar.updateSeries.mutationOptions(options)),
    removeSeries: useMutation(trpc.calendar.removeSeries.mutationOptions(options)),
    restoreSeries: useMutation(trpc.calendar.restoreSeries.mutationOptions(options)),
    editOccurrence: useMutation(trpc.calendar.editOccurrence.mutationOptions(options)),
    restoreOccurrence: useMutation(trpc.calendar.restoreOccurrence.mutationOptions(options)),
    add: useMutation(trpc.calendar.add.mutationOptions(options)),
    update: useMutation(trpc.calendar.update.mutationOptions(options)),
    remove: useMutation(trpc.calendar.remove.mutationOptions(options)),
    restore: useMutation(trpc.calendar.restore.mutationOptions(options)),
  };
}
