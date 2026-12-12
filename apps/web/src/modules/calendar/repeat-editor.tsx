import { StepperInput } from '../../components/ui/stepper-input.tsx';
import { addDays, dayDate } from '../../lib/day.ts';
import { m } from '../../paraglide/messages.js';
import { cyclePreview, overlappingKeys, pairsText, type RuleRow } from './series-rule.ts';

const field = 'min-h-touch rounded-md bg-muted px-md text-body outline-2 outline-transparent focus:outline-accent';
const timeField = `${field} aria-invalid:outline-danger w-full min-w-0`;
const pill =
  'min-h-touch cursor-pointer rounded-full border border-border px-md text-label aria-pressed:bg-foreground aria-pressed:text-background';
const PREVIEW_DAYS = 12;
const DEFAULT_CYCLE = 6;
const dateLabel = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: 'numeric' });

type Props = {
  every: number | null;
  rows: RuleRow[];
  fromDay: string;
  untilDay: string;
  /** Times a new day or pair starts with: the ones typed above the switch. */
  seed: { start: string | null; end: string | null };
  onEvery: (every: number | null) => void;
  onRows: (rows: RuleRow[]) => void;
  onFromDay: (day: string) => void;
  onUntilDay: (day: string) => void;
};

/** The repeat rule of a series: weekly weekdays or an N-day cycle, each day with one or more time pairs. */
export function RepeatEditor({ every, rows, fromDay, untilDay, seed, onEvery, onRows, onFromDay, onUntilDay }: Props) {
  const weekdays = [
    m.calendar_repeat_monday(),
    m.calendar_repeat_tuesday(),
    m.calendar_repeat_wednesday(),
    m.calendar_repeat_thursday(),
    m.calendar_repeat_friday(),
    m.calendar_repeat_saturday(),
    m.calendar_repeat_sunday(),
  ];
  const keys = every === null ? [1, 2, 3, 4, 5, 6, 7] : Array.from({ length: every }, (_, index) => index);
  const active = keys.filter((key) => rows.some((row) => row.key === key));
  const bad = overlappingKeys(rows);
  const cycleDate = (key: number) => (fromDay ? dateLabel.format(dayDate(addDays(fromDay, key))) : '');
  const keyName = (key: number) =>
    every === null ? (weekdays[key - 1] ?? '') : m.calendar_cycle_day({ n: key + 1, date: cycleDate(key) });
  const keyShort = (key: number) => (every === null ? (weekdays[key - 1] ?? '') : `G${key + 1}`);
  const firstTimes = { start: rows[0]?.start ?? seed.start, end: rows[0]?.end ?? seed.end };

  function chooseMode(next: 'weekly' | 'cycle') {
    if ((next === 'cycle') === (every !== null)) return;
    const weekday = fromDay ? new Date(`${fromDay}T00:00:00Z`).getUTCDay() || 7 : 1;
    onEvery(next === 'cycle' ? DEFAULT_CYCLE : null);
    onRows([{ key: next === 'cycle' ? 0 : weekday, ...firstTimes }]);
  }
  function changeEvery(next: number) {
    onEvery(next);
    onRows(rows.filter((row) => row.key < next));
  }
  function toggle(key: number) {
    onRows(
      active.includes(key)
        ? rows.filter((row) => row.key !== key)
        : [...rows, { key, ...firstTimes }].toSorted((a, b) => a.key - b.key),
    );
  }
  const edit = (target: RuleRow, patch: Partial<RuleRow>) =>
    onRows(rows.map((row) => (row === target ? { ...row, ...patch } : row)));
  function addPair(key: number) {
    const at = rows.findLastIndex((row) => row.key === key) + 1;
    onRows([...rows.slice(0, at), { key, start: null, end: null }, ...rows.slice(at)]);
  }

  const rest = keys.filter((key) => !active.includes(key));
  const preview = every === null ? [] : cyclePreview(rows, every, PREVIEW_DAYS);

  return (
    <div className="flex flex-col gap-md">
      <div className="flex gap-xs">
        <button type="button" aria-pressed={every === null} onClick={() => chooseMode('weekly')} className={pill}>
          {m.calendar_repeat_weekly()}
        </button>
        <button type="button" aria-pressed={every !== null} onClick={() => chooseMode('cycle')} className={pill}>
          {m.calendar_repeat_cycle()}
        </button>
      </div>
      {every !== null && (
        <div className="flex items-center gap-sm">
          <span className="text-label text-muted-foreground">{m.calendar_cycle_of()}</span>
          <StepperInput
            value={every}
            onValueChange={changeEvery}
            label={m.calendar_cycle_of()}
            decreaseLabel={m.calendar_cycle_less()}
            increaseLabel={m.calendar_cycle_more()}
            min={2}
            max={28}
            unit={m.calendar_cycle_days()}
            className="w-number-field"
          />
        </div>
      )}
      <fieldset
        className="flex flex-wrap gap-xs"
        aria-label={every === null ? m.calendar_weekdays() : m.calendar_cycle_pills()}
      >
        {keys.map((key) => (
          <button
            key={key}
            type="button"
            aria-label={keyShort(key)}
            aria-pressed={active.includes(key)}
            onClick={() => toggle(key)}
            className={`${pill} flex-1 basis-touch px-0`}
          >
            {every === null ? keyShort(key).slice(0, 3) : `G${key + 1}`}
          </button>
        ))}
      </fieldset>
      {active.map((key) => {
        const pairs = rows.filter((row) => row.key === key);
        const name = keyName(key);
        return (
          <div key={key} className="flex items-start gap-sm">
            <span className="flex min-h-touch w-label-col shrink-0 items-center text-label">{name}</span>
            <div className="flex min-w-0 flex-1 flex-col gap-sm">
              {pairs.map((row, index) => (
                <div key={`${key}-${rows.indexOf(row)}`} className="flex items-center gap-sm">
                  <input
                    aria-label={m.calendar_repeat_day_start({ day: name })}
                    aria-invalid={bad.has(key) || undefined}
                    type="time"
                    value={row.start ?? ''}
                    onChange={(event) => edit(row, { start: event.target.value || null })}
                    className={timeField}
                  />
                  <span className="text-caption text-muted-foreground">{m.calendar_pair_to()}</span>
                  <input
                    aria-label={m.calendar_repeat_day_end({ day: name })}
                    aria-invalid={bad.has(key) || undefined}
                    type="time"
                    value={row.end ?? ''}
                    onChange={(event) => edit(row, { end: event.target.value || null })}
                    className={timeField}
                  />
                  {pairs.length > 1 && (
                    <button
                      type="button"
                      aria-label={m.calendar_pair_remove({ times: pairsText([row]) || String(index + 1) })}
                      onClick={() => onRows(rows.filter((other) => other !== row))}
                      className="size-touch shrink-0 cursor-pointer rounded-full border border-border text-body text-muted-foreground"
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
              {bad.has(key) && (
                <p role="alert" className="text-caption text-danger">
                  {m.calendar_pair_overlap({ day: keyShort(key) })}
                </p>
              )}
              <div>
                <button
                  type="button"
                  aria-label={`${m.calendar_pair_add()}: ${name}`}
                  onClick={() => addPair(key)}
                  className="min-h-touch cursor-pointer px-sm text-label text-accent"
                >
                  {m.calendar_pair_add()}
                </button>
              </div>
            </div>
          </div>
        );
      })}
      {every !== null && rest.length > 0 && (
        <p className="text-caption text-muted-foreground">
          {m.calendar_cycle_rest({ days: rest.map((key) => `G${key + 1}`).join(', ') })}
        </p>
      )}
      <div className="flex gap-xs">
        <label className="flex min-w-0 flex-1 flex-col gap-xs">
          <span className="text-label text-muted-foreground">
            {every === null ? m.calendar_repeat_from() : m.calendar_repeat_from_cycle()}
          </span>
          <input type="date" value={fromDay} onChange={(event) => onFromDay(event.target.value)} className={field} />
        </label>
        <label className="flex min-w-0 flex-1 flex-col gap-xs">
          <span className="text-label text-muted-foreground">{m.calendar_repeat_until()}</span>
          <input type="date" value={untilDay} onChange={(event) => onUntilDay(event.target.value)} className={field} />
        </label>
      </div>
      {every !== null && fromDay && (
        <div className="flex flex-col gap-xs">
          <span className="text-label text-muted-foreground">{m.calendar_upcoming()}</span>
          <ol className="grid grid-cols-6 gap-3xs">
            {preview.map((day) => (
              <li
                key={day.index}
                className={`flex flex-col gap-3xs rounded-md border px-3xs py-xs text-center ${day.rows.length ? 'border-border' : 'border-dashed border-border text-muted-foreground'}`}
              >
                <span className="text-caption">{cycleDate(day.index)}</span>
                {day.rows.length ? (
                  day.rows.map((row) => (
                    <span key={`${row.start}-${row.end}`} className="text-figure">
                      {pairsText([row])}
                    </span>
                  ))
                ) : (
                  <span className="text-caption">{m.calendar_rest()}</span>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
