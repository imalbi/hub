import { useQuery } from '@tanstack/react-query';
import { m } from '../../paraglide/messages.js';
import { useTRPC } from '../../lib/trpc.ts';
import { NoteCard } from '../notes/card.tsx';
import { openCapture } from '../notes/store.ts';
import { useNotes } from '../notes/use-notes.ts';

/** A day projects existing post-its and the stored Brief; opening it never generates content. */
export function DayNotes({ day }: { day: string }) {
  const trpc = useTRPC();
  const notes = (useNotes().data ?? []).filter((note) => note.forDay === day);
  const brief = useQuery(trpc.brief.latest.queryOptions());
  const stored = brief.data?.status === 'ready' && brief.data.day === day ? brief.data : null;
  return (
    <section aria-label={m.notes_title()} className="flex flex-col gap-sm">
      <ul className="flex flex-col gap-sm">
        {notes.map((note) => (
          <NoteCard key={note.id} note={note} />
        ))}
      </ul>
      <button
        type="button"
        className="min-h-touch cursor-pointer self-start rounded-full border border-border px-md text-label hover:bg-muted"
        onClick={() => openCapture(undefined, null, day)}
      >
        {m.notes_add()}
      </button>
      {stored && (
        <details className="rounded-md border border-border p-sm">
          <summary className="min-h-touch cursor-pointer text-label">{m.calendar_day_brief()}</summary>
          <ul className="flex flex-col gap-xs text-body">
            {stored.bullets.map((bullet, index) => (
              <li key={index}>{bullet}</li>
            ))}
          </ul>
          <button
            type="button"
            className="min-h-touch cursor-pointer text-label underline"
            onClick={() => openCapture(undefined, { source: 'brief', id: day, title: m.calendar_day_brief() }, day)}
          >
            {m.calendar_brief_note()}
          </button>
        </details>
      )}
    </section>
  );
}
