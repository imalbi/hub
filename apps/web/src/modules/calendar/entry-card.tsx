import type { PointerEvent } from 'react';
import { isOther, type DayEntry } from './days.ts';
import { metaLine } from './kinds.ts';
import { formatWith } from './participants.ts';

// Cards of the week: the module's colour language, as in the month's chips (work filled, own and shifts outlined, post-its italic).
const cardStyle: Record<DayEntry['kind'], string> = {
  work: 'bg-accent text-background',
  event: 'border border-foreground/25',
  shift: 'border border-foreground/25',
  note: 'bg-foreground/15 italic',
  study: 'bg-foreground/10',
};

export interface EntryDragProps {
  isDragging: boolean;
  onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void;
  suppressClick: () => boolean;
}

/** Visual body of a week entry card, shared with the floating drag preview. */
export function EntryCardBody({ entry }: { entry: DayEntry }) {
  const tone = entry.kind === 'work' ? 'text-background/70' : 'text-muted-foreground';
  const withText = entry.kind !== 'shift' ? formatWith(entry.people ?? []) : null;
  const place = entry.kind !== 'shift' ? entry.own?.place : null;
  return (
    <>
      <span className={`text-caption ${tone}`}>{metaLine(entry)}</span>
      <span className="text-label font-normal">{entry.title}</span>
      {place && <span className={`text-caption ${tone}`}>{place}</span>}
      {withText && <span className={`text-caption ${tone}`}>{withText}</span>}
    </>
  );
}

export function entryCardClass(entry: DayEntry) {
  // Someone else's event: a dashed hairline and muted text, never the owner's outline.
  const look = isOther(entry)
    ? 'border border-dashed border-foreground/25 text-muted-foreground'
    : cardStyle[entry.kind];
  return `flex w-full flex-col gap-3xs wrap-break-word hyphens-auto rounded-md px-xs py-xs text-left ${look}`;
}

/** One item as a card: muted "when · kind" line, then its title. An own event or a linked item is a button. */
export function EntryCard({
  entry,
  onOpen,
  drag,
}: {
  entry: DayEntry;
  onOpen: (entry: DayEntry) => void;
  drag?: EntryDragProps;
}) {
  const card = entryCardClass(entry);
  const lines = <EntryCardBody entry={entry} />;
  const draggable = Boolean(entry.own && drag);
  return entry.own || entry.href ? (
    <button
      type="button"
      onPointerDown={draggable ? drag?.onPointerDown : undefined}
      onClick={() => {
        if (drag?.suppressClick()) return;
        onOpen(entry);
      }}
      style={drag?.isDragging ? { borderStyle: 'dashed', opacity: 0.4 } : undefined}
      className={`${card} ${draggable ? 'cursor-grab touch-none select-none' : 'cursor-pointer'}`}
    >
      {lines}
    </button>
  ) : (
    <div className={card}>{lines}</div>
  );
}
