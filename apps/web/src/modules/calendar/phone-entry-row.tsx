import { m } from '../../paraglide/messages.js';
import { isOther, type DayEntry } from './days.ts';
import { kindName } from './kinds.ts';

/** Subtitle for a phone calendar or Oggi row: what the left column (`lead`) does not already say. */
function formatPhoneEntryDetail(entry: DayEntry, lead: string): string | undefined {
  const { start, end } = entry.own ?? {};
  if (start && end && lead === start)
    return `${m.phone_calendar_until_detail({ time: end })}${entry.label ? ` · ${entry.label}` : ''}`;
  if (entry.span) return entry.span;
  if (entry.own?.end && entry.own.start) {
    return `${entry.own.start} - ${entry.own.end}${entry.label ? ` · ${entry.label}` : ''}`;
  }
  if (entry.label) return entry.label;
  if (!entry.time) return m.phone_calendar_all_day_detail();
  return undefined;
}

/** Single row inside a phone Oggi / Calendario card, keeping own vs shared event styling consistent. */
export function PhoneEntryRow({
  entry,
  lead,
  onOpen,
  hideLead = false,
}: {
  entry: DayEntry;
  lead: string;
  /** Keeps `lead` for screen readers only: the row above already shows it. */
  hideLead?: boolean;
  onOpen: (entry: DayEntry) => void;
}) {
  const other = isOther(entry);
  const detail = formatPhoneEntryDetail(entry, lead);
  const titleText = other && entry.kind !== 'shift' ? `${entry.title} · ${entry.own.whose}` : entry.title;
  const tag = entry.kind !== 'event' ? kindName(entry.kind) : null;
  const body = (
    <>
      <span style={{ width: '2.75rem' }} className="shrink-0 text-label text-muted-foreground tabular-nums">
        {hideLead ? <span className="sr-only">{lead}</span> : lead}
      </span>
      <span className={`min-w-0 flex-1 ${other ? 'border-l border-dashed border-border pl-sm' : ''}`}>
        <span
          className={`block truncate text-label leading-snug ${
            other ? 'font-normal text-muted-foreground' : 'font-medium text-foreground'
          }`}
        >
          {titleText}
        </span>
        {detail && <span className="block truncate text-caption text-muted-foreground">{detail}</span>}
      </span>
      {tag && (
        <span className="shrink-0 rounded-full border border-border px-xs py-3xs text-caption text-muted-foreground">
          {tag}
        </span>
      )}
    </>
  );

  if (entry.own || entry.href) {
    return (
      <button
        type="button"
        onClick={() => onOpen(entry)}
        className="flex min-h-touch w-full min-w-0 cursor-pointer items-center gap-sm py-xs text-left focus-visible:outline focus-visible:outline-accent"
      >
        {body}
      </button>
    );
  }
  return <div className="flex min-h-touch min-w-0 items-center gap-sm py-xs">{body}</div>;
}
