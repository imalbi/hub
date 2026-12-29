import { useSearch } from '../../lib/zone-search.ts';
import { z } from '../../lib/zod-csp.ts';
import { useEffect, useRef, useState } from 'react';
import { localDay } from '../../lib/day.ts';
import { useNarrow } from '../../lib/use-narrow.ts';
import { useNow } from '../../lib/use-now.ts';
import { AgendaView } from './agenda.tsx';
import { monthOf } from './days.ts';
import { EventDialog, type EventDraft } from './event-dialog.tsx';
import { peekCalendarHighlight, subscribeCalendarHighlight } from './highlight.ts';
import { MonthView } from './month.tsx';
import { PhoneCalendar } from './phone-calendar.tsx';
import { useEventUndo, useOpenEntry } from './entry-actions.ts';
import { useViewState } from './view-state.ts';
import { WeekView } from './week.tsx';

const daySearch = z.object({ day: z.iso.date().optional().catch(undefined) });

/** Calendario: Mese, Settimana or Agenda (the choice is remembered), the event card and the Annulla toast. */
export function CalendarPage() {
  const narrow = useNarrow();
  const today = localDay(new Date(useNow('clock')));
  const requestedDay = daySearch.parse(useSearch({ strict: false })).day;
  const initialDay = peekCalendarHighlight()?.day ?? requestedDay ?? today;
  const { view, setView, show, setShow } = useViewState();
  const [month, setMonth] = useState(() => monthOf(initialDay));
  const [selected, setSelected] = useState(initialDay);
  const [anchor, setAnchor] = useState(initialDay);
  const [draft, setDraft] = useState<EventDraft>(null);
  const open = useOpenEntry(setDraft);
  const showUndo = useEventUndo();

  const appliedDay = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!requestedDay || appliedDay.current === requestedDay) return;
    appliedDay.current = requestedDay;
    setMonth(monthOf(requestedDay));
    setSelected(requestedDay);
    setView('month');
  }, [requestedDay, setView]);

  useEffect(() => {
    return subscribeCalendarHighlight(() => {
      const pending = peekCalendarHighlight();
      if (!pending) return;
      setMonth(monthOf(pending.day));
      setSelected(pending.day);
      setAnchor(pending.day);
      setView('month');
    });
  }, [setView]);

  function select(day: string) {
    setSelected(day);
    // A grey day of the next or the last month moves the grid to it.
    if (monthOf(day) !== month) setMonth(monthOf(day));
  }

  const controls = {
    view,
    onView: setView,
    onNew: () => setDraft({ day: view === 'month' ? selected : view === 'week' ? anchor : today }),
  };
  return (
    <div className="flex min-h-0 flex-1 gap-lg">
      {narrow ? (
        <PhoneCalendar
          today={today}
          selected={selected}
          onSelect={select}
          show={show}
          open={open}
          onNew={() => setDraft({ day: selected })}
        />
      ) : (
        <>
          {view === 'month' && (
            <MonthView
              today={today}
              month={month}
              setMonth={setMonth}
              selected={selected}
              setSelected={setSelected}
              select={select}
              open={open}
              controls={controls}
            />
          )}
          {view === 'week' && (
            <WeekView
              today={today}
              anchor={anchor}
              setAnchor={setAnchor}
              show={show}
              setShow={setShow}
              open={open}
              controls={controls}
            />
          )}
          {view === 'agenda' && (
            <AgendaView today={today} show={show} setShow={setShow} open={open} controls={controls} />
          )}
        </>
      )}
      <EventDialog draft={draft} onClose={() => setDraft(null)} onSaved={select} onRemoved={showUndo} />
    </div>
  );
}
