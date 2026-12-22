import { CalendarBlankIcon, PlusIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { Calendar } from '../../components/ui/calendar.tsx';
import { MultiSelect } from '../../components/ui/multi-select.tsx';
import { Switch } from '../../components/ui/switch.tsx';
import { ButtonGroup } from '../../components/ui/button-group.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import { localDay } from '../../lib/day.ts';
import { parseDay } from '../../lib/parse-day.ts';
import { m } from '../../paraglide/messages.js';
import { dayTitle, type CalendarEvent } from './days.ts';
import { peopleByEvent, sameNameList } from './participants.ts';
import { RepeatEditor } from './repeat-editor.tsx';
import { overlappingKeys, type RuleRow } from './series-rule.ts';
import { useCalendarContacts, useEventActions, useEventPeople } from './use-calendar.tsx';
import { ActionButton } from '../../components/ui/action-button.tsx';

// The calendar also edits events already past, so it has no useful minimum.
const EARLIEST = '2000-01-01';

/** What the card opens on: a new event for a day, or an existing one. Null keeps it closed. */
export type EventDraft = { event: CalendarEvent; people?: string[] } | { day: string } | null;
export type RemovedEvent =
  | { id: string; title: string; kind: 'event' | 'series' }
  | { id: string; title: string; kind: 'occurrence'; day: string };

/** The card for a new or an existing event: Invio saves, Esc closes, Elimina removes with Annulla (in the page). */
export function EventDialog({
  draft,
  onClose,
  onSaved,
  onRemoved,
}: {
  draft: EventDraft;
  onClose: () => void;
  onSaved: (day: string) => void;
  onRemoved: (event: RemovedEvent) => void;
}) {
  // Two time pairs a row do not fit the narrow card, so it widens while the repeat rule shows.
  const [wide, setWide] = useState(false);
  const close = () => {
    setWide(false);
    onClose();
  };
  return (
    <Dialog
      open={draft !== null}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={draft && 'event' in draft ? draft.event.title : m.calendar_new()}
      size={wide ? 'md' : 'sm'}
      className="bg-surface"
    >
      {draft && <EventForm draft={draft} onClose={close} onWide={setWide} onSaved={onSaved} onRemoved={onRemoved} />}
    </Dialog>
  );
}

const field = 'min-h-touch rounded-md bg-muted px-md text-body outline-2 outline-transparent focus:outline-accent';

// Its own component so the draft starts fresh every time the dialog opens on something.
function EventForm({
  draft,
  onClose,
  onWide,
  onSaved,
  onRemoved,
}: {
  draft: NonNullable<EventDraft>;
  onClose: () => void;
  onWide: (wide: boolean) => void;
  onSaved: (day: string) => void;
  onRemoved: (event: RemovedEvent) => void;
}) {
  const actions = useEventActions();
  const editing = 'event' in draft ? draft.event : null;
  const draftPeople = 'event' in draft ? draft.people : undefined;
  const [today] = useState(() => localDay(new Date()));
  const { contacts, canUseContacts } = useCalendarContacts(!editing?.seriesId);
  const fallbackPeople = useEventPeople(
    { from: editing?.day ?? today, to: editing?.day ?? today },
    !!editing && !editing.seriesId && draftPeople === undefined && canUseContacts,
  );
  const loadedPeople =
    draftPeople ??
    (editing && fallbackPeople.isSuccess ? (peopleByEvent(fallbackPeople.data).get(editing.id) ?? []) : undefined);

  const [savedId, setSavedId] = useState<string | null>(editing?.id ?? null);
  const [title, setTitle] = useState(editing?.title ?? '');
  const [shift, setShift] = useState(editing?.kind === 'shift');
  const [person, setPerson] = useState(editing?.person ?? '');
  const [place, setPlace] = useState(editing?.place ?? '');
  const [showPlace, setShowPlace] = useState(!!editing?.place);
  const [withChoice, setWithChoice] = useState<string[] | null>(draftPeople ?? null);
  const [confirmedPeople, setConfirmedPeople] = useState<string[] | null>(draftPeople ?? null);
  const [withOpenChoice, setWithOpenChoice] = useState<boolean | null>(draftPeople ? draftPeople.length > 0 : null);
  const [withError, setWithError] = useState(false);
  const withInputRef = useRef<HTMLInputElement>(null);
  const placeInputRef = useRef<HTMLInputElement>(null);
  const focusWithRef = useRef(false);
  const focusPlaceRef = useRef(false);
  const savingRef = useRef(false);

  const [day, setDay] = useState(editing?.day ?? ('day' in draft ? draft.day : today));
  const [start, setStart] = useState(editing?.start ?? '');
  const [end, setEnd] = useState(editing?.end ?? '');
  const [scope, setScope] = useState<'day' | 'series' | null>(editing?.seriesId ? null : 'day');
  const [repeat, setRepeat] = useState(false);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [every, setEvery] = useState<number | null>(null);
  const [fromDay, setFromDay] = useState(editing?.day ?? ('day' in draft ? draft.day : today));
  const [untilDay, setUntilDay] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [typedDay, setTypedDay] = useState('');
  const [unknownDay, setUnknownDay] = useState(false);

  const withPeople = withChoice ?? loadedPeople ?? [];
  const savedPeople = confirmedPeople ?? loadedPeople ?? [];
  const showWith = withOpenChoice ?? (loadedPeople !== undefined && loadedPeople.length > 0);
  const showExtras = !shift && !repeat && !editing?.seriesId;
  // Saving replaces the whole list: until the saved one is known, adding a name would drop the others.
  const canEditWith = canUseContacts && (!editing || loadedPeople !== undefined);
  const showWithField = canEditWith && showWith;
  const showWithButton = canEditWith && !showWith;
  const showPlaceField = showPlace;
  const showPlaceButton = !showPlace;

  // Focus a newly revealed field once after the user opens it (never on reopen when it is already filled).
  useEffect(() => {
    if (showWithField && focusWithRef.current) {
      focusWithRef.current = false;
      withInputRef.current?.focus();
    }
  }, [showWithField]);
  useEffect(() => {
    if (showPlaceField && focusPlaceRef.current) {
      focusPlaceRef.current = false;
      placeInputRef.current?.focus();
    }
  }, [showPlaceField]);

  const pending =
    actions.add.isPending ||
    actions.update.isPending ||
    actions.setWith.isPending ||
    actions.addSeries.isPending ||
    actions.updateSeries.isPending ||
    actions.editOccurrence.isPending ||
    actions.removeSeries.isPending;
  // A shift may end the next day, so only an event has an order to keep.
  const badTimes = !shift && end !== '' && (start === '' || end <= start);
  const rulesValid =
    rules.length > 0 &&
    overlappingKeys(rules).size === 0 &&
    rules.every((rule) => (shift ? !!rule.start && !!rule.end : !rule.end || (!!rule.start && rule.end > rule.start)));
  const ready =
    scope !== null &&
    (shift
      ? person.trim().length > 0 && (repeat || (start !== '' && end !== ''))
      : title.trim().length > 0 && (repeat || !badTimes)) &&
    (!repeat || (rulesValid && fromDay !== '' && (!untilDay || untilDay >= fromDay)));

  function chooseScope(next: 'day' | 'series') {
    setScope(next);
    const series = editing?.series;
    if (next === 'series' && series) {
      setTitle(series.title);
      setShift(series.kind === 'shift');
      setPerson(series.person ?? '');
      setEvery(series.every ?? null);
      setRules(
        series.days.flatMap(({ weekday, offset, start, end }) => {
          const key = series.every ? offset : weekday;
          return key === undefined ? [] : [{ key, start, end }];
        }),
      );
      setFromDay(series.fromDay);
      setUntilDay(series.untilDay ?? '');
      setRepeat(true);
      onWide(true);
    } else {
      setTitle(editing?.title ?? '');
      setShift(editing?.kind === 'shift');
      setPerson(editing?.person ?? '');
      setStart(editing?.start ?? '');
      setEnd(editing?.end ?? '');
      setRepeat(false);
      onWide(false);
    }
  }
  function changeRepeat(value: boolean) {
    setRepeat(value);
    onWide(value);
    if (value && !rules.length)
      setRules([{ key: new Date(`${day}T00:00:00Z`).getUTCDay() || 7, start: start || null, end: end || null }]);
    if (value) setFromDay(day);
  }
  function pick(next: string) {
    setDay(next);
    setChoosing(false);
    setTypedDay('');
    setUnknownDay(false);
  }
  function readTypedDay() {
    const next = parseDay(typedDay, today, 'future');
    if (next) pick(next);
    else setUnknownDay(true);
  }
  async function save() {
    if (!ready || pending || savingRef.current) return;
    savingRef.current = true;
    setWithError(false);
    const input: {
      title: string;
      day: string;
      start: string | null;
      end: string | null;
      kind: 'event' | 'shift';
      person: string | null;
      place: string | null;
    } = {
      title: shift ? m.calendar_kind_shift() : title,
      day,
      start: start || null,
      end: end || null,
      kind: shift ? 'shift' : 'event',
      person: shift ? person : null,
      // Turning an event into a shift clears its place; on a series occurrence keep whatever the row already holds.
      place: shift ? null : editing?.seriesId ? (editing.place ?? null) : place.trim() || null,
    };
    try {
      if (repeat) {
        const series = {
          title: input.title,
          kind: input.kind,
          person: input.person,
          days: rules.map(({ key, start, end }) =>
            every === null ? { weekday: key, start, end } : { offset: key, start, end },
          ),
          every,
          fromDay,
          untilDay: untilDay || null,
        };
        if (editing?.seriesId && scope === 'series')
          await actions.updateSeries.mutateAsync({ id: editing.seriesId, ...series });
        else {
          const created = await actions.addSeries.mutateAsync(series);
          if (editing) {
            try {
              await actions.remove.mutateAsync({ id: editing.id });
            } catch (error) {
              await actions.removeSeries.mutateAsync({ id: created.id });
              throw error;
            }
          }
        }
      } else if (editing?.seriesId && editing.seriesDay) {
        await actions.editOccurrence.mutateAsync({ seriesId: editing.seriesId, day: editing.seriesDay, fields: input });
      } else {
        let eventId = savedId;
        if (eventId) await actions.update.mutateAsync({ ...input, id: eventId });
        else {
          const created = await actions.add.mutateAsync(input);
          eventId = created.id;
          setSavedId(eventId);
        }
        const nextPeople = shift ? [] : withPeople;
        if (canEditWith && !sameNameList(nextPeople, savedPeople)) {
          try {
            await actions.setWith.mutateAsync({ id: eventId, people: nextPeople });
            setConfirmedPeople(nextPeople);
          } catch {
            setWithError(true);
            return;
          }
        }
      }
      onSaved(day);
      onClose();
    } catch {
      // The error line below says it; the draft stays.
    } finally {
      savingRef.current = false;
    }
  }
  async function remove() {
    if (!editing || scope === null) return;
    try {
      if (editing.seriesId && scope === 'series') {
        await actions.removeSeries.mutateAsync({ id: editing.seriesId });
        onRemoved({ id: editing.seriesId, title: editing.title, kind: 'series' });
      } else if (editing.seriesId && editing.seriesDay) {
        await actions.editOccurrence.mutateAsync({ seriesId: editing.seriesId, day: editing.seriesDay, fields: null });
        onRemoved({ id: editing.seriesId, day: editing.seriesDay, title: editing.title, kind: 'occurrence' });
      } else {
        await actions.remove.mutateAsync({ id: editing.id });
        onRemoved({ id: editing.id, title: editing.title, kind: 'event' });
      }
      onClose();
    } catch {
      /* The error line keeps the draft open. */
    }
  }
  const failed =
    withError ||
    actions.add.isError ||
    actions.update.isError ||
    actions.remove.isError ||
    actions.addSeries.isError ||
    actions.updateSeries.isError ||
    actions.removeSeries.isError ||
    actions.editOccurrence.isError;
  const contactOptions = (contacts.data ?? []).map((entry) => ({ value: entry.name, label: entry.name }));
  const addButtonClass =
    '-ml-sm inline-flex min-h-touch cursor-pointer items-center gap-xs rounded-full px-sm text-label font-medium text-foreground hover:bg-muted';

  return (
    <div className="flex flex-col gap-md">
      {editing?.seriesId && (
        <div className="flex flex-col gap-xs">
          <p className="text-label text-muted-foreground">{m.calendar_occurrence_choose()}</p>
          <ButtonGroup
            label={m.calendar_occurrence_choose()}
            collapseLabels={false}
            className="self-start"
            items={[
              {
                id: 'day',
                label: m.calendar_occurrence_only(),
                active: scope === 'day',
                onClick: () => chooseScope('day'),
              },
              {
                id: 'series',
                label: m.calendar_occurrence_series(),
                active: scope === 'series',
                onClick: () => chooseScope('series'),
              },
            ]}
          />
        </div>
      )}
      <Switch label={m.calendar_event_shift()} checked={shift} onCheckedChange={setShift} />
      <label className="flex flex-col gap-xs">
        <span className="text-label text-muted-foreground">
          {shift ? m.calendar_event_person() : m.calendar_event_title()}
        </span>
        <input
          key={shift ? 'person' : 'title'}
          data-initial-focus=""
          value={shift ? person : title}
          maxLength={shift ? 60 : 120}
          onChange={(event) => (shift ? setPerson : setTitle)(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void save();
            }
          }}
          className={field}
        />
      </label>
      {!repeat && (
        <>
          <div className="flex flex-col gap-xs">
            <span className="text-label text-muted-foreground">{m.calendar_event_day()}</span>
            <button
              type="button"
              aria-expanded={choosing}
              aria-label={`${m.calendar_pick_day()}: ${dayTitle(day)}`}
              onClick={() => setChoosing((open) => !open)}
              className={`${field} flex cursor-pointer items-center justify-between text-left`}
            >
              <span>{dayTitle(day)}</span>
              <CalendarBlankIcon className="size-icon-sm" aria-hidden />
            </button>
          </div>
          {choosing && (
            <div className="flex flex-col gap-sm rounded-md border border-border p-sm">
              <label className="flex flex-col gap-2xs">
                <span className="text-caption text-muted-foreground">{m.calendar_type_day()}</span>
                <input
                  value={typedDay}
                  placeholder={m.calendar_type_day_placeholder()}
                  aria-invalid={unknownDay || undefined}
                  onChange={(event) => {
                    setTypedDay(event.target.value);
                    setUnknownDay(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      readTypedDay();
                    }
                  }}
                  className={`${field} placeholder:text-muted-foreground`}
                />
                {unknownDay && <span className="text-caption text-danger">{m.calendar_day_unknown()}</span>}
              </label>
              <Calendar
                value={day}
                onValueChange={pick}
                min={EARLIEST}
                previousLabel={m.calendar_month_previous()}
                nextLabel={m.calendar_month_next()}
              />
            </div>
          )}
        </>
      )}
      {!repeat && (
        <div className="flex gap-md">
          <label className="flex flex-1 flex-col gap-xs">
            <span className="text-label text-muted-foreground">{m.calendar_event_start()}</span>
            <input type="time" value={start} onChange={(event) => setStart(event.target.value)} className={field} />
          </label>
          <label className="flex flex-1 flex-col gap-xs">
            <span className="text-label text-muted-foreground">{m.calendar_event_end()}</span>
            <input
              type="time"
              value={end}
              aria-invalid={badTimes || undefined}
              onChange={(event) => setEnd(event.target.value)}
              className={field}
            />
          </label>
        </div>
      )}
      {!repeat && badTimes && <p className="text-caption text-danger">{m.calendar_event_times()}</p>}
      {showExtras && showWithField && (
        <div className="flex flex-col gap-xs">
          <span className="text-label text-muted-foreground">{m.calendar_event_with()}</span>
          <MultiSelect
            variant="chips"
            allowCreate
            maxItems={20}
            maxLength={60}
            inputRef={withInputRef}
            label={m.calendar_event_with()}
            hideLabel
            placeholder={m.calendar_event_with_placeholder()}
            options={contactOptions}
            value={withPeople}
            onValueChange={setWithChoice}
            onSubmit={() => void save()}
            copy={{
              filter: m.calendar_event_with_filter(),
              selectAll: '',
              selectNone: '',
              none: m.calendar_event_with_none(),
              create: (name) => m.calendar_event_with_create({ name }),
              remove: (name) => m.calendar_event_with_remove({ name }),
            }}
          />
        </div>
      )}
      {showExtras && (showWithButton || showPlaceButton) && (
        <div className="flex gap-md">
          {showWithButton && (
            <button
              type="button"
              onClick={() => {
                focusWithRef.current = true;
                setWithOpenChoice(true);
              }}
              className={addButtonClass}
            >
              <PlusIcon className="size-icon-sm" aria-hidden />
              {m.calendar_event_with()}
            </button>
          )}
          {showPlaceButton && (
            <button
              type="button"
              onClick={() => {
                focusPlaceRef.current = true;
                setShowPlace(true);
              }}
              className={addButtonClass}
            >
              <PlusIcon className="size-icon-sm" aria-hidden />
              {m.calendar_event_place()}
            </button>
          )}
        </div>
      )}
      {showExtras && showPlaceField && (
        <label className="flex flex-col gap-xs">
          <span className="text-label text-muted-foreground">{m.calendar_event_place()}</span>
          <input
            ref={placeInputRef}
            value={place}
            maxLength={120}
            placeholder={m.calendar_event_place_placeholder()}
            onChange={(event) => setPlace(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void save();
              }
            }}
            className={`${field} placeholder:text-muted-foreground`}
          />
        </label>
      )}
      {(!editing?.seriesId || scope === 'series') && (
        <Switch
          label={m.calendar_repeat()}
          checked={repeat}
          onCheckedChange={changeRepeat}
          disabled={!!editing?.seriesId}
        />
      )}
      {repeat && (
        <RepeatEditor
          every={every}
          rows={rules}
          fromDay={fromDay}
          untilDay={untilDay}
          seed={{ start: start || null, end: end || null }}
          onEvery={setEvery}
          onRows={setRules}
          onFromDay={setFromDay}
          onUntilDay={setUntilDay}
        />
      )}
      <div className="flex items-center justify-between gap-md">
        <p className="text-caption text-muted-foreground">{m.calendar_event_hint()}</p>
        <div className="flex gap-xs">
          {editing && (
            <ActionButton variant="outline" disabled={scope === null || pending} onClick={() => void remove()}>
              {m.calendar_event_remove()}
            </ActionButton>
          )}
          <button
            type="button"
            disabled={!ready || pending}
            onClick={() => void save()}
            className="min-h-touch cursor-pointer rounded-full bg-foreground px-lg text-label font-medium text-background disabled:opacity-50"
          >
            {m.calendar_event_save()}
          </button>
        </div>
      </div>
      {failed && (
        <p role="alert" className="text-caption text-danger">
          {withError ? m.calendar_event_with_error() : m.calendar_event_error()}
        </p>
      )}
    </div>
  );
}
