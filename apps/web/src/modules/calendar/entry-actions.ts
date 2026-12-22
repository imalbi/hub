import { useRouter } from '@tanstack/react-router';
import { toast } from '../../components/ui/toast-stack.tsx';
import { m } from '../../paraglide/messages.js';
import type { DayEntry } from './days.ts';
import type { EventDraft, RemovedEvent } from './event-dialog.tsx';
import { useEventActions } from './use-calendar.tsx';

const UNDO_MS = 8000;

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
