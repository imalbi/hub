import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { PlusIcon } from '@phosphor-icons/react';
import { LoadingSkeleton } from '../components/ui/loading-skeleton.tsx';
import { addDays, localDay } from '../lib/day.ts';
import { useIsOn, useLiveModuleUIs } from '../lib/enabled-modules.ts';
import { TodayLineAction, TodayLineLink } from '../components/today-row.tsx';
import type { TodayDay } from '../lib/module-ui.ts';
import { useNow } from '../lib/use-now.ts';
import { useContributions } from '../modules/calendar/contributions.tsx';
import { agendaDays, dayTitle, entriesByDay, weekdayName } from '../modules/calendar/days.ts';
import { EventDialog, type EventDraft } from '../modules/calendar/event-dialog.tsx';
import { PhoneEntryRow } from '../modules/calendar/phone-entry-row.tsx';
import { useEventUndo, useOpenEntry } from '../modules/calendar/entry-actions.ts';
import { useEvents } from '../modules/calendar/use-calendar.tsx';
import { splitNotes } from '../modules/notes/days.ts';
import { openCapture } from '../modules/notes/store.ts';
import { useNotes } from '../modules/notes/use-notes.ts';
import { useTodayLines } from './today-lines.tsx';
import { m } from '../paraglide/messages.js';

const TODAY: TodayDay[] = ['today'];
const UPCOMING_DAYS = 7;
const MAX_UPCOMING_ROWS = 5;

/** Narrow phone Oggi home (boards TelefonoNavC / TelefonoStati): scheduled today, due post-its, and upcoming days. */
export function PhoneToday() {
  const isOn = useIsOn();
  const notesOn = isOn('notes');
  const today = localDay(new Date(useNow('clock')));
  const range = { from: today, to: addDays(today, UPCOMING_DAYS) };
  const eventsQuery = useEvents(range, 'today');
  const contributions = useContributions(range);
  const notesQuery = useNotes();
  const [draft, setDraft] = useState<EventDraft>(null);
  const openEntry = useOpenEntry(setDraft);
  const showUndo = useEventUndo();

  const { probes, linesOf } = useTodayLines(useLiveModuleUIs(), TODAY);
  // Only lines with something to do: the others repeat the events above or belong to their module's own page.
  const actionLines = linesOf('today').filter((line) => line.action);

  const byDay = entriesByDay(eventsQuery.data ?? [], contributions.items);
  // Today's post-its are rendered via `dueNotes` below (which also includes older undone notes).
  const todayEntries = (byDay.get(today) ?? []).filter((entry) => entry.kind !== 'note');
  const dueNotes = notesOn ? splitNotes(notesQuery.data ?? [], today).due : [];
  const upcomingDays = agendaDays(byDay, addDays(today, 1), UPCOMING_DAYS);
  const upcomingRows = upcomingDays.flatMap(({ day, entries }) => entries.map((entry) => ({ day, entry })));
  const shownUpcoming = upcomingRows.slice(0, MAX_UPCOMING_ROWS);
  const remainingUpcoming = Math.max(0, upcomingRows.length - shownUpcoming.length);

  return (
    <div className="flex min-w-0 flex-col gap-md">
      {contributions.sources}
      {probes}
      <header className="flex items-end justify-between gap-sm px-2xs pt-xs">
        <div className="min-w-0">
          <h1 className="text-heading font-semibold text-foreground">{m.today_title()}</h1>
          <p className="text-caption text-muted-foreground capitalize">{dayTitle(today)}</p>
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
        <h2 className="mb-2xs text-caption font-semibold tracking-wider text-muted-foreground uppercase">
          {m.phone_today_scheduled()}
        </h2>
        {eventsQuery.isPending ? (
          <LoadingSkeleton label={m.tile_loading()} variant="list" rows={3} />
        ) : todayEntries.length === 0 && actionLines.length === 0 && dueNotes.length === 0 ? (
          <p className="py-sm text-label text-muted-foreground">{m.phone_today_empty()}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-dashed divide-border">
            {todayEntries.map((entry) => (
              <li key={entry.id} className="min-w-0">
                <PhoneEntryRow entry={entry} lead={entry.time ?? m.phone_calendar_all_day()} onOpen={openEntry} />
              </li>
            ))}
            {actionLines.map((line) => {
              const text = (
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-label font-medium text-foreground">{line.text}</span>
                  {line.chip && <span className="block truncate text-caption text-muted-foreground">{line.chip}</span>}
                </span>
              );
              return (
                <li key={line.id} className="flex min-w-0 items-center gap-sm">
                  <span style={{ width: '2.75rem' }} aria-hidden="true" className="shrink-0" />
                  {line.href ? (
                    <TodayLineLink
                      href={line.href}
                      className="flex min-h-touch min-w-0 flex-1 items-center py-xs focus-visible:outline focus-visible:outline-accent"
                    >
                      {text}
                    </TodayLineLink>
                  ) : (
                    text
                  )}
                  {line.action && <TodayLineAction action={line.action} />}
                </li>
              );
            })}
            {dueNotes.map((note) => (
              <li key={note.id} className="min-w-0">
                <div className="flex min-h-touch min-w-0 items-center gap-sm py-xs">
                  <span style={{ width: '2.75rem' }} aria-hidden="true" className="shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-label font-medium text-foreground">{note.text}</span>
                    <span className="block truncate text-caption text-muted-foreground">{m.notes_today_heading()}</span>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {shownUpcoming.length > 0 && (
        <section className="rounded-lg border border-border bg-surface px-md py-sm">
          <h2 className="mb-2xs text-caption font-semibold tracking-wider text-muted-foreground uppercase">
            {m.phone_today_upcoming()}
          </h2>
          <ul className="flex flex-col divide-y divide-dashed divide-border">
            {shownUpcoming.map(({ day, entry }) => (
              <li key={`${day}-${entry.id}`} className="min-w-0">
                <PhoneEntryRow entry={entry} lead={weekdayName(day)} onOpen={openEntry} />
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
