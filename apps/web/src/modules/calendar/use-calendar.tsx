import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { useTRPC } from '../../lib/trpc.ts';
import { visibleEvents, type Where } from './days.ts';

export type Range = { from: string; to: string };

function isForbidden(error: unknown): boolean {
  return error instanceof TRPCClientError && String(error.data?.code) === 'FORBIDDEN';
}

const ownerOnlyQuery = {
  retry: (count: number, error: unknown) => !isForbidden(error) && count < 3,
  refetchOnWindowFocus: (query: { state: { error: unknown } }) => !isForbidden(query.state.error),
  refetchOnMount: (query: { state: { error: unknown } }) => !isForbidden(query.state.error),
};

/** Every calendar's events in the range, cut to the people the owner shows in this view (Impostazioni > Calendario). */
export function useEvents(range: Range, where: Where = 'calendar', inlineError = false) {
  const trpc = useTRPC();
  const people = useQuery(trpc.calendar.people.queryOptions());
  return useQuery(
    trpc.calendar.range.queryOptions(
      { ...range, who: 'all' },
      {
        select: (events) => visibleEvents(events, people.data, where),
        ...(inlineError ? { meta: { inlineError: true } } : {}),
      },
    ),
  );
}

/** Owner-only list of all known people; a paired phone receives 403 once with no retry loop. */
export function useCalendarContacts(enabled = true) {
  const trpc = useTRPC();
  const query = useQuery(trpc.calendar.contacts.queryOptions(undefined, { enabled, ...ownerOnlyQuery }));
  return {
    contacts: query,
    canUseContacts: query.isSuccess && !isForbidden(query.error),
  };
}

/** Owner-only participants for events in `[from, to]`; a paired phone receives 403 once with no retry loop. */
export function useEventPeople(range: Range, enabled = true) {
  const trpc = useTRPC();
  return useQuery(trpc.calendar.withPeople.queryOptions(range, { enabled, ...ownerOnlyQuery }));
}

export function useCalendarPeople() {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const people = useSuspenseQuery(trpc.calendar.people.queryOptions(undefined, { meta: { inlineError: true } }));
  const update = useMutation(
    // Returned, so a Switch waits for the fresh list before it settles.
    trpc.calendar.updatePerson.mutationOptions({
      meta: { inlineError: true },
      onSuccess: () => cache.invalidateQueries({ queryKey: trpc.calendar.people.queryKey() }),
    }),
  );
  return { people, update };
}

export function useEventActions() {
  const trpc = useTRPC();
  const cache = useQueryClient();
  // The prefix of every range query: a change on any day may sit in the month shown, in Oggi or in a neighbour.
  // A new name on an event adds a person, so people, contacts and participant lists refresh with the ranges.
  const refresh = () =>
    Promise.all([
      cache.invalidateQueries({ queryKey: trpc.calendar.range.queryKey() }),
      cache.invalidateQueries({ queryKey: trpc.calendar.people.queryKey() }),
      cache.invalidateQueries({ queryKey: trpc.calendar.withPeople.queryKey() }),
      cache.invalidateQueries({ queryKey: trpc.calendar.contacts.queryKey() }),
    ]);
  const options = { onSuccess: refresh };
  return {
    addSeries: useMutation(trpc.calendar.addSeries.mutationOptions({ ...options, meta: { inlineError: true } })),
    updateSeries: useMutation(trpc.calendar.updateSeries.mutationOptions({ ...options, meta: { inlineError: true } })),
    removeSeries: useMutation(trpc.calendar.removeSeries.mutationOptions({ ...options, meta: { inlineError: true } })),
    restoreSeries: useMutation(trpc.calendar.restoreSeries.mutationOptions(options)),
    editOccurrence: useMutation(
      trpc.calendar.editOccurrence.mutationOptions({ ...options, meta: { inlineError: true } }),
    ),
    restoreOccurrence: useMutation(trpc.calendar.restoreOccurrence.mutationOptions(options)),
    add: useMutation(trpc.calendar.add.mutationOptions({ ...options, meta: { inlineError: true } })),
    update: useMutation(trpc.calendar.update.mutationOptions({ ...options, meta: { inlineError: true } })),
    setWith: useMutation(trpc.calendar.setWith.mutationOptions({ ...options, meta: { inlineError: true } })),
    remove: useMutation(trpc.calendar.remove.mutationOptions({ ...options, meta: { inlineError: true } })),
    restore: useMutation(trpc.calendar.restore.mutationOptions(options)),
  };
}
