import type { Db } from '../../db/index.ts';
import { capLines, MAX_CONTEXT_SUMMARY_CHARS } from '../../core/assistant-context.ts';
import { localDay } from '../../core/day.ts';
import { collectCalendarItems, collectNoteItems } from './brief.ts';
import { createCalendar, type Who } from './calendar.ts';

export function buildCoreContextLines(
  db: Db,
  now: Date,
  isClosed: (target: string) => boolean = () => false,
): { today: string; lines: string[] } {
  const today = localDay(now);
  return {
    today,
    lines: [
      ...(isClosed('calendar') ? [] : calendarLines(db, now, today)),
      ...(isClosed('notes') ? [] : noteLines(db)),
    ],
  };
}

function calendarLines(db: Db, now: Date, today: string) {
  const endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7);
  const to = localDay(endDate);
  const todayPeople = createCalendar(db)
    .people()
    .filter((person) => person.showToday)
    .map((person) => person.name);
  const who: Who = todayPeople.length > 0 ? ['owner', ...todayPeople] : 'owner';
  const calendarItems = collectCalendarItems(db, today, to, who, 40);
  const lines: string[] = [
    `Calendario (${today} .. ${to}, giorni non elencati = nessun impegno; tra quadre l'id per modificare o togliere):`,
  ];
  if (calendarItems.length === 0) {
    lines.push('- Nessun impegno nei prossimi 7 giorni.');
  } else {
    for (const item of calendarItems) {
      const time = item.start ? ` ${item.start}${item.end ? `-${item.end}` : ''}` : '';
      const owner = item.person ? ` (${item.person})` : '';
      lines.push(
        `- ${item.day}${time}: ${item.title}${owner} [${item.seriesId ? `seriesId ${item.seriesId}` : `id ${item.id}`}]`,
      );
    }
  }

  return lines;
}

function noteLines(db: Db) {
  const noteItems = collectNoteItems(db, { limit: 20 });
  const lines = ['Post-it aperti:'];
  if (noteItems.length === 0) {
    lines.push('- Nessun post-it aperto.');
  } else {
    for (const note of noteItems) {
      lines.push(`- ${note.forDay}: ${note.text} [id ${note.id}]`);
    }
  }

  return lines;
}

/** Builds the core calendar and open post-its summary from a database handle (used by offline replay). */
export function buildCoreContextSummary(db: Db, now = new Date(), isClosed?: (target: string) => boolean): string {
  return capLines(buildCoreContextLines(db, now, isClosed).lines, MAX_CONTEXT_SUMMARY_CHARS);
}
