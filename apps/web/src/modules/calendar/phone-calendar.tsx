import { CaretLeftIcon, CaretRightIcon, PlusIcon } from '@phosphor-icons/react';
import { useEffect } from 'react';
import { EmptyState } from '../../components/ui/empty-state.tsx';
import { LoadingSkeleton } from '../../components/ui/loading-skeleton.tsx';
import { addDays } from '../../lib/day.ts';
import { useIsOn } from '../../lib/enabled-modules.ts';
import { capitalize } from '../jobs/schedule-format.ts';
import { m } from '../../paraglide/messages.js';
import { useContributions } from './contributions.tsx';
import { DayFailure, dayRetry } from './day-failure.tsx';
import {
  agendaDays,
  agendaName,
  dayTitle,
  entriesByDay,
  filterEntries,
  monthOf,
  monthTitle,
  weekdayName,
  weekDays,
  type DayEntry,
  type Show,
} from './days.ts';
import { matchesHighlight, useCalendarHighlight } from './highlight.ts';
import { PhoneEntryRow } from './phone-entry-row.tsx';
import { useEvents } from './use-calendar.tsx';
import { PhonePage } from '../../components/phone-page.tsx';
import { useNotes } from '../notes/use-notes.ts';
import { IconButton } from '../../components/ui/button.tsx';

const AGENDA_LOOKAHEAD_DAYS = 30;
const DAY_DOT_PX = 4;

function daySectionHeading(day: string, today: string): string {
  const tomorrow = addDays(today, 1);
  if (day === today || day === tomorrow) {
    const label = agendaName(day, today, { today: m.calendar_today(), tomorrow: m.calendar_tomorrow() });
    return `${label}, ${dayTitle(day)}`;
  }
  return dayTitle(day);
}

/** Narrow phone Calendario (boards TelefonoCalendario / TelefonoStati): week strip + grouped day agenda cards. */
export function PhoneCalendar({
  today,
  selected,
  onSelect,
  show,
  open,
  onNew,
}: {
  today: string;
  selected: string;
  onSelect: (day: string) => void;
  show: Show;
  open: (entry: DayEntry) => void;
  onNew: () => void;
}) {
  const stripDays = weekDays(selected);
  const stripStart = stripDays[0] ?? selected;
  const stripEnd = stripDays[stripDays.length - 1] ?? selected;
  const agendaEnd = addDays(selected, AGENDA_LOOKAHEAD_DAYS);
  const range = {
    from: stripStart <= selected ? stripStart : selected,
    to: agendaEnd >= stripEnd ? agendaEnd : stripEnd,
  };

  const events = useEvents(range, 'calendar', true);
  const isOn = useIsOn();
  // The post-its arrive through the contributions, which cannot tell a failed read from none.
  const notes = useNotes();
  const failure = dayRetry(events, isOn('notes') ? notes : null);
  const retry =
    failure &&
    (async () => {
      reload();
      await failure();
    });
  const { items, sources, reload } = useContributions(range);
  const byDay = entriesByDay(events.data ?? [], items);
  const shown = new Map([...byDay].map(([day, entries]) => [day, filterEntries(entries, show)] as const));
  const list = agendaDays(shown, selected, AGENDA_LOOKAHEAD_DAYS);
  const litId = useCalendarHighlight(list.flatMap(({ entries }) => entries));
  useEffect(() => {
    if (!litId) return;
    document.querySelector('[data-calendar-lit="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [litId]);

  return (
    <PhonePage
      title={m.calendar_chip()}
      subtitle={
        <button
          type="button"
          onClick={() => onSelect(today)}
          className="relative cursor-pointer text-caption text-muted-foreground after:absolute after:inset-x-0 after:top-1/2 after:h-touch after:-translate-y-1/2 hover:text-foreground focus-visible:outline focus-visible:outline-accent"
        >
          {capitalize(monthTitle(monthOf(selected)))}
        </button>
      }
      actions={
        <>
          <IconButton
            variant="secondary"
            label={m.calendar_week_previous()}
            onClick={() => onSelect(addDays(selected, -7))}
          >
            <CaretLeftIcon aria-hidden="true" className="size-icon" />
          </IconButton>
          <IconButton variant="secondary" label={m.calendar_week_next()} onClick={() => onSelect(addDays(selected, 7))}>
            <CaretRightIcon aria-hidden="true" className="size-icon" />
          </IconButton>
          <IconButton variant="secondary" label={m.calendar_new()} onClick={onNew}>
            <PlusIcon aria-hidden="true" className="size-icon" />
          </IconButton>
        </>
      }
      pinned={
        <>
          <fieldset className={`m-0 flex gap-xs border-0 p-0 ${events.isPending ? 'opacity-60' : ''}`}>
            <legend className="sr-only">{m.calendar_view_week()}</legend>
            {stripDays.map((day) => {
              const active = day === selected;
              const hasEntries = (shown.get(day)?.length ?? 0) > 0;
              const weekdayInitial = weekdayName(day).slice(0, 1).toUpperCase();
              const dayNumber = day.slice(8, 10).replace(/^0/, '');
              return (
                <button
                  key={day}
                  type="button"
                  aria-label={dayTitle(day)}
                  aria-pressed={active}
                  aria-current={day === today ? 'date' : undefined}
                  onClick={() => onSelect(day)}
                  className={`flex flex-1 cursor-pointer flex-col items-center gap-3xs rounded-lg py-xs text-caption transition-colors focus-visible:outline focus-visible:outline-accent ${
                    active ? 'bg-foreground/15 text-foreground' : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  <span>{weekdayInitial}</span>
                  <span
                    className={`rounded-full px-xs text-body tabular-nums ${
                      day === today ? 'bg-foreground font-semibold text-background' : 'font-medium text-foreground'
                    }`}
                  >
                    {dayNumber}
                  </span>
                  <span
                    aria-hidden="true"
                    style={{ width: DAY_DOT_PX, height: DAY_DOT_PX }}
                    className={`rounded-full bg-current ${hasEntries ? 'opacity-60' : 'opacity-0'}`}
                  />
                </button>
              );
            })}
          </fieldset>

          {retry && <DayFailure retry={retry} />}
        </>
      }
    >
      {sources}
      {events.isPending ? (
        <LoadingSkeleton label={m.tile_loading()} variant="list" leading="dot" rows={5} />
      ) : list.length === 0 ? (
        !retry && <EmptyState scene="calendar" title={m.calendar_empty()} />
      ) : (
        <>
          {list.map(({ day, entries }) => (
            <section key={day} className="flex flex-col gap-xs">
              <h2 className="px-2xs text-caps text-muted-foreground">{daySectionHeading(day, today)}</h2>
              <div className="rounded-lg border border-border bg-surface px-md py-2xs">
                <ul className="flex flex-col divide-y divide-dashed divide-border">
                  {entries.map((entry) => {
                    const lit = matchesHighlight(entry, litId);
                    return (
                      <li
                        key={entry.id}
                        data-calendar-lit={lit || undefined}
                        className={`min-w-0 ${lit ? 'calendar-highlight -mx-xs rounded-md px-xs' : ''}`}
                      >
                        <PhoneEntryRow entry={entry} lead={entry.time ?? ''} onOpen={open} />
                      </li>
                    );
                  })}
                </ul>
              </div>
            </section>
          ))}
        </>
      )}
    </PhonePage>
  );
}
