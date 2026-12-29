import { useRouter } from '@tanstack/react-router';
import { TRPCClientError } from '@trpc/client';
import { toast } from '../../components/ui/toast-stack.tsx';
import { m } from '../../paraglide/messages.js';
import { weekdayLongName, type CalendarEvent, type DayEntry } from './days.ts';
import type { EventDraft, RemovedEvent } from './event-dialog.tsx';
import { useEventActions } from './use-calendar.tsx';

const UNDO_MS = 8000;

export function occurrenceFields(event: CalendarEvent, day: string) {
  return {
    title: event.title,
    day,
    start: event.start,
    end: event.end,
    kind: event.kind,
    person: event.whose === 'owner' ? null : event.whose,
    place: event.place,
  };
}

/** Opens an entry: the owner's event in its card, another module's entry on its own page. */
export function useOpenEntry(onEdit: (draft: EventDraft) => void) {
  const router = useRouter();
  return function open(entry: DayEntry) {
    if (entry.own) onEdit({ event: entry.own, ...(entry.people ? { people: [...entry.people] } : {}) });
    else if (entry.href) router.history.push(entry.href);
  };
}

/** The Annulla toast after an event, a series or one occurrence is removed. */
export function useEventUndo() {
  const actions = useEventActions();
  return function showUndo(event: RemovedEvent) {
    toast(m.calendar_removed(), {
      id: 'calendar-undo',
      duration: UNDO_MS,
      action: {
        label: m.calendar_undo(),
        ariaLabel: m.calendar_undo_named({ title: event.title }),
        onClick: () => {
          if (event.kind === 'series') void actions.restoreSeries.mutateAsync({ id: event.id });
          else if (event.kind === 'occurrence')
            void actions.restoreOccurrence.mutateAsync({ seriesId: event.id, day: event.day });
          else void actions.restore.mutateAsync({ id: event.id });
        },
      },
    });
  };
}

/** The Annulla toast and error notice after dragging an event to another day. */
export function useMoveFeedback() {
  const actions = useEventActions();
  function showMoveError(error: unknown) {
    const reason = error instanceof TRPCClientError && error.message ? error.message : m.calendar_event_error();
    toast(m.calendar_move_error({ reason }), { id: 'calendar-drag-error', type: 'error' });
  }
  function showMoved(event: CalendarEvent, targetDay: string) {
    const isOccurrence = Boolean(event.seriesId && event.seriesDay);
    const label = isOccurrence
      ? m.calendar_moved_occurrence({
          title: event.title,
          fromDay: weekdayLongName(event.day),
          day: weekdayLongName(targetDay),
        })
      : m.calendar_moved({ title: event.title, day: weekdayLongName(targetDay) });
    toast(label, {
      id: 'calendar-undo',
      duration: UNDO_MS,
      action: {
        label: m.calendar_undo(),
        ariaLabel: m.calendar_undo_named({ title: event.title }),
        onClick: () => {
          const restore =
            event.id.startsWith('series:') && event.seriesId && event.seriesDay
              ? actions.restoreOccurrence.mutateAsync({ seriesId: event.seriesId, day: event.seriesDay })
              : actions.update.mutateAsync({ id: event.id, title: event.title, day: event.day });
          void restore.catch(showMoveError);
        },
      },
    });
  }
  return { showMoved, showMoveError };
}
