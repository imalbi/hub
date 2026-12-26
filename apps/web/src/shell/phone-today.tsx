import { useState } from 'react';
import { useIsFetching } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { PlusIcon } from '@phosphor-icons/react';
import { LoadingSkeleton } from '../components/ui/loading-skeleton.tsx';
import { addDays, localDay } from '../lib/day.ts';
import { useIsOn, useLiveModuleUIs } from '../lib/enabled-modules.ts';
import type { TodayDay } from '../lib/module-ui.ts';
import { useNow } from '../lib/use-now.ts';
import { useContributions } from '../modules/calendar/contributions.tsx';
import { DayFailure, dayRetry } from '../modules/calendar/day-failure.tsx';
import { agendaDays, dayTitle, entriesByDay, weekdayName } from '../modules/calendar/days.ts';
import { EventDialog, type EventDraft } from '../modules/calendar/event-dialog.tsx';
import { capitalize } from '../modules/jobs/schedule-format.ts';
import { PhoneEntryRow } from '../modules/calendar/phone-entry-row.tsx';
import { useEventUndo, useOpenEntry } from '../modules/calendar/entry-actions.ts';
import { useEvents } from '../modules/calendar/use-calendar.tsx';
import { splitNotes } from '../modules/notes/days.ts';
import { openCapture } from '../modules/notes/store.ts';
import { useNotes } from '../modules/notes/use-notes.ts';
import { PhoneLineRow, PhoneNoteRow } from './phone-today-rows.tsx';
import { useTodayLines } from './today-lines.tsx';
import { m } from '../paraglide/messages.js';
import { PhoneTitle } from '../components/phone-title.tsx';

const TODAY: TodayDay[] = ['today'];
const EVENING: TodayDay[] = ['today', 'tomorrow'];
/** From this local hour to midnight the phone also shows tomorrow. */
const TOMORROW_FROM_HOUR = 19;
const UPCOMING_DAYS = 7;
const MAX_UPCOMING_ROWS = 5;

/** Narrow phone Oggi home (boards TelefonoNavC / TelefonoStati): scheduled today, due post-its, and upcoming days. */
export function PhoneToday() {
  const isOn = useIsOn();
  const notesOn = isOn('notes');
  const now = new Date(useNow('clock'));
  const today = localDay(now);
  const evening = now.getHours() >= TOMORROW_FROM_HOUR;
  const tomorrow = addDays(today, 1);
  const range = { from: today, to: addDays(today, UPCOMING_DAYS) };
  const eventsQuery = useEvents(range, 'today', true);
  const contributions = useContributions(range);
  const notesQuery = useNotes();
  const [draft, setDraft] = useState<EventDraft>(null);
  const retry = dayRetry(eventsQuery, notesOn ? notesQuery : null);
  const openEntry = useOpenEntry(setDraft);
  const showUndo = useEventUndo();

  // Without the calendar's lines: they repeat the events the cards already list.
  const modules = useLiveModuleUIs().filter((module) => module.name !== 'calendar');
  const { probes, linesOf } = useTodayLines(modules, evening ? EVENING : TODAY);
  // First loads only, so that a tomorrow still loading does not read as empty; one that keeps failing does not count.
  const firstLoads = useIsFetching({
    predicate: (query) => query.state.data === undefined && query.state.errorUpdateCount === 0,
  });
  // Only lines with something to do or to know: the others repeat the events above or belong to their module's own page.
  const actionLines = linesOf('today').filter((line) => line.action || line.news);

  const byDay = entriesByDay(eventsQuery.data ?? [], contributions.items);
  // Today's post-its are rendered via `dueNotes` below (which also includes older undone notes).
  const todayEntries = (byDay.get(today) ?? []).filter((entry) => entry.kind !== 'note');
  const dueNotes = notesOn ? splitNotes(notesQuery.data ?? [], today).due : [];
  const tomorrowLines = evening ? linesOf('tomorrow') : [];
  // Studio's line stands for its calendar blocks of the same day.
  const hasStudyLine = tomorrowLines.some((line) => line.href?.startsWith('/desk/studio'));
  const tomorrowEntries = (byDay.get(tomorrow) ?? []).filter(
    (entry) => entry.kind !== 'note' && !(entry.kind === 'study' && hasStudyLine),
  );
  const tomorrowNotes = notesOn ? (notesQuery.data ?? []).filter((note) => note.forDay === tomorrow) : [];
  const tomorrowEmpty = tomorrowEntries.length + tomorrowNotes.length + tomorrowLines.length === 0;
  const upcomingDays = agendaDays(byDay, addDays(today, evening ? 2 : 1), UPCOMING_DAYS - (evening ? 1 : 0));
  const upcomingRows = upcomingDays.flatMap(({ day, entries }) => entries.map((entry) => ({ day, entry })));
  const shownUpcoming = upcomingRows.slice(0, MAX_UPCOMING_ROWS);
  const remainingUpcoming = Math.max(0, upcomingRows.length - shownUpcoming.length);

  return (
    <div className="flex min-w-0 flex-col gap-md">
      {contributions.sources}
      {probes}
      <header className="flex items-end justify-between gap-sm px-2xs pt-xs">
        <div className="min-w-0">
          <PhoneTitle>{m.today_title()}</PhoneTitle>
          <p className="text-caption text-muted-foreground">{capitalize(dayTitle(today))}</p>
        </div>
        {notesOn && (
          <button
            type="button"
            aria-label={m.notes_add()}
            onClick={() => openCapture('today')}
            className="flex size-touch shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-surface text-foreground transition-colors hover:bg-muted focus-visible:outline focus-visible:outline-accent"
          >
            <PlusIcon aria-hidden="true" className="size-icon" />
          </button>
        )}
      </header>

      <section className="rounded-lg border border-border bg-surface px-md py-sm">
        <h2 className="mb-2xs text-caps text-muted-foreground">{m.phone_today_scheduled()}</h2>
        {eventsQuery.isPending ? (
          <LoadingSkeleton label={m.tile_loading()} variant="list" rows={3} />
        ) : !retry && todayEntries.length === 0 && actionLines.length === 0 && dueNotes.length === 0 ? (
          <p className="py-sm text-label text-muted-foreground">{m.phone_today_empty()}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-dashed divide-border">
            {todayEntries.map((entry) => (
              <li key={entry.id} className="min-w-0">
                <PhoneEntryRow entry={entry} lead={entry.time ?? ''} onOpen={openEntry} />
              </li>
            ))}
            {actionLines.map((line) => (
              <PhoneLineRow key={line.id} line={line} />
            ))}
            {dueNotes.map((note) => (
              <PhoneNoteRow key={note.id} note={note} caption={m.notes_today_heading()} />
            ))}
          </ul>
        )}
        {retry && <DayFailure retry={retry} />}
      </section>

      {evening && (
        <section className="rounded-lg border border-border bg-surface px-md py-sm">
          <h2 className="mb-2xs text-caps text-muted-foreground">{m.today_tomorrow({ day: dayTitle(tomorrow) })}</h2>
          {eventsQuery.isPending || (tomorrowEmpty && firstLoads > 0) ? (
            <LoadingSkeleton label={m.tile_loading()} variant="list" rows={3} />
          ) : !retry && tomorrowEmpty ? (
            <p className="py-sm text-label text-muted-foreground">{m.phone_today_tomorrow_empty()}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-dashed divide-border">
              {tomorrowEntries.map((entry) => (
                <li key={entry.id} className="min-w-0">
                  <PhoneEntryRow entry={entry} lead={entry.time ?? ''} onOpen={openEntry} />
                </li>
              ))}
              {tomorrowNotes.map((note) => (
                <PhoneNoteRow key={note.id} note={note} caption={m.phone_today_tomorrow_note()} />
              ))}
              {tomorrowLines.map((line) => (
                <PhoneLineRow key={line.id} line={line} />
              ))}
            </ul>
          )}
          {retry && <DayFailure retry={retry} />}
        </section>
      )}

      {shownUpcoming.length > 0 && (
        <section className="rounded-lg border border-border bg-surface px-md py-sm">
          <h2 className="mb-2xs text-caps text-muted-foreground">{m.phone_today_upcoming()}</h2>
          <ul className="flex flex-col divide-y divide-dashed divide-border">
            {shownUpcoming.map(({ day, entry }, index) => (
              <li key={`${day}-${entry.id}`} className="min-w-0">
                <PhoneEntryRow
                  entry={entry}
                  lead={weekdayName(day)}
                  hideLead={shownUpcoming[index - 1]?.day === day}
                  onOpen={openEntry}
                />
              </li>
            ))}
            {remainingUpcoming > 0 && (
              <li className="min-w-0">
                <Link
                  to="/desk/$module"
                  params={{ module: 'calendar' }}
                  className="flex min-h-touch min-w-0 items-center gap-sm py-xs focus-visible:outline focus-visible:outline-accent"
                >
                  <span style={{ width: '2.75rem' }} aria-hidden="true" className="shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-label font-medium text-foreground">
                      {m.today_more({ count: remainingUpcoming })}
                    </span>
                    <span className="block truncate text-caption text-muted-foreground">{m.inbox_open_calendar()}</span>
                  </span>
                </Link>
              </li>
            )}
          </ul>
        </section>
      )}

      <EventDialog draft={draft} onClose={() => setDraft(null)} onSaved={() => setDraft(null)} onRemoved={showUndo} />
    </div>
  );
}
