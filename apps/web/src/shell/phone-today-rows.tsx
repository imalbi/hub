import { NoteIcon } from '@phosphor-icons/react';
import { TodayLineAction, TodayLineLink } from '../components/today-row.tsx';
import { SwipeActions } from '../components/ui/swipe-actions.tsx';
import type { TodayLine } from '../lib/module-ui.ts';
import type { Note } from '../modules/notes/days.ts';
import { useNoteActions } from '../modules/notes/use-notes.ts';
import { m } from '../paraglide/messages.js';

/** The rows the phone Oggi's day cards share beside `PhoneEntryRow`; the spacer keeps them on the entries' column. */
function Spacer() {
  return <span style={{ width: '2.75rem' }} aria-hidden="true" className="shrink-0" />;
}

export function PhoneLineRow({ line }: { line: TodayLine }) {
  const caption = [line.chip, line.value].filter(Boolean).join(' · ');
  const text = (
    <span className="min-w-0 flex-1">
      <span className="line-clamp-2 text-label font-medium text-foreground">{line.text}</span>
      {caption && <span className="block truncate text-caption text-muted-foreground">{caption}</span>}
    </span>
  );
  return (
    <li className="flex min-w-0 items-center gap-sm">
      <Spacer />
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
}

export function PhoneNoteRow({ note, caption }: { note: Note; caption: string }) {
  const actions = useNoteActions();
  return (
    <li className="min-w-0">
      <SwipeActions
        label={note.text}
        className="-mx-md"
        surfaceClassName="bg-surface"
        action={{
          id: 'remove',
          label: m.notes_remove(),
          ariaLabel: m.notes_remove_named({ text: note.text }),
          icon: <NoteIcon aria-hidden="true" />,
          tone: 'neutral',
          removes: true,
          onAction: () => actions.remove(note),
        }}
        statusText={{
          done: () => m.notes_removed(),
          failed: () => m.palette_error(),
        }}
      >
        <div className="flex min-h-touch min-w-0 items-center gap-sm px-md py-xs">
          <Spacer />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-label font-medium text-foreground">{note.text}</span>
            <span className="block truncate text-caption text-muted-foreground">{caption}</span>
          </span>
        </div>
      </SwipeActions>
    </li>
  );
}
