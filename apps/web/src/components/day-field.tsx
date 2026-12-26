import { CalendarBlankIcon } from '@phosphor-icons/react';
import { useId, useRef, useState } from 'react';
import { localDay } from '../lib/day.ts';
import { parseDay, type Direction } from '../lib/parse-day.ts';
import { dayTitle } from '../modules/calendar/days.ts';
import { m } from '../paraglide/messages.js';
import { Calendar } from './ui/calendar.tsx';

// The calendar also reaches days already past, so it has no useful minimum of its own.
const EARLIEST = '2000-01-01';
const box = 'min-h-touch rounded-md px-md text-body outline-2 outline-transparent focus:outline-accent';
// The whole field, a frame later: scroll anchoring may push the button out of view when the picker grows the page.
const reveal = (panel: HTMLDivElement | null) => {
  if (panel) requestAnimationFrame(() => panel.parentElement?.scrollIntoView({ block: 'nearest' }));
};

/**
 * One day, "YYYY-MM-DD" or '' for none. The picker opens in the flow, under its own button, so it never covers the
 * field or leaves the screen.
 */
export function DayField({
  label,
  hideLabel,
  name = label,
  value,
  onValueChange,
  min = EARLIEST,
  max,
  direction = 'future',
  clearLabel,
  error,
  inset,
}: {
  label: string;
  /** The label stays as the accessible name, for a caller that already shows one. */
  hideLabel?: boolean;
  /** What the button says before the day, when it differs from the label. */
  name?: string;
  value: string;
  onValueChange: (day: string) => void;
  min?: string;
  max?: string;
  /** How a typed day without a year reads. */
  direction?: Direction;
  /** Offers to empty the field, only where an empty day means something. */
  clearLabel?: string;
  error?: string;
  /** On a `bg-muted` panel, where the field's own muted ground would not show. */
  inset?: boolean;
}) {
  const ground = inset ? 'bg-surface' : 'bg-muted';
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [unknown, setUnknown] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const errorId = useId();
  const [today] = useState(() => localDay(new Date()));
  // Where empty means something, the field says it.
  const shown = value ? dayTitle(value) : (clearLabel ?? m.calendar_pick_day());

  function close() {
    setOpen(false);
    setTyped('');
    setUnknown(false);
    trigger.current?.focus({ preventScroll: true });
  }
  function pick(next: string) {
    onValueChange(next);
    close();
  }
  function readTyped() {
    const next = parseDay(typed, today, direction);
    if (next && next >= min && (!max || next <= max)) pick(next);
    else setUnknown(true);
  }

  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- only catches Escape from the controls inside
    <div
      className="flex min-w-0 flex-col gap-md"
      onKeyDown={(event) => {
        if (!open || event.key !== 'Escape') return;
        // Without preventDefault the dialog or sheet around the field would close too.
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <div className="flex flex-col gap-xs">
        {!hideLabel && <span className="text-label text-muted-foreground">{label}</span>}
        <button
          ref={trigger}
          type="button"
          aria-expanded={open}
          aria-label={`${name}: ${shown}`}
          aria-describedby={error ? errorId : undefined}
          onClick={() => (open ? close() : setOpen(true))}
          className={`${box} ${ground} flex cursor-pointer items-center justify-between gap-sm text-left`}
        >
          <span>{shown}</span>
          <CalendarBlankIcon className="size-icon-sm shrink-0" aria-hidden />
        </button>
        {error && (
          <span id={errorId} className="text-caption text-danger">
            {error}
          </span>
        )}
      </div>
      {open && (
        <div ref={reveal} className="flex flex-col gap-sm">
          <label className="flex flex-col gap-2xs">
            <span className="text-caption text-muted-foreground">{m.calendar_type_day()}</span>
            <input
              value={typed}
              placeholder={m.calendar_type_day_placeholder()}
              aria-invalid={unknown || undefined}
              onChange={(event) => {
                setTyped(event.target.value);
                setUnknown(false);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  readTyped();
                }
              }}
              className={`${box} ${ground} min-w-0 placeholder:text-muted-foreground`}
            />
            {unknown && <span className="text-caption text-danger">{m.calendar_day_unknown()}</span>}
          </label>
          <Calendar
            value={value || null}
            onValueChange={pick}
            min={min}
            max={max}
            initial={today < min ? min : today}
            previousLabel={m.calendar_month_previous()}
            nextLabel={m.calendar_month_next()}
          />
          {clearLabel && value && (
            <button
              type="button"
              onClick={() => pick('')}
              className="min-h-touch cursor-pointer self-start px-sm text-label text-accent"
            >
              {clearLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
