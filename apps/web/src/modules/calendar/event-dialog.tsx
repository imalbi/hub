import { PlusIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { DayField } from '../../components/day-field.tsx';
import { MultiSelect } from '../../components/ui/multi-select.tsx';
import { Switch } from '../../components/ui/switch.tsx';
import { ButtonGroup } from '../../components/ui/button-group.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import { localDay } from '../../lib/day.ts';
import { createDraftStore } from '../../lib/drafts.ts';
import { m } from '../../paraglide/messages.js';
import { type CalendarEvent } from './days.ts';
import { dropEmptied, useFieldDraft, type Kept } from './field-draft.ts';
import { peopleByEvent, sameNameList } from './participants.ts';
import { RepeatEditor } from './repeat-editor.tsx';
import { daysRuleLabel } from './rule-label.ts';
import { dateFrom, overlappingKeys, ruleKind, type DateRule, type RuleRow } from './series-rule.ts';
import { useCalendarContacts, useEventActions, useEventPeople } from './use-calendar.tsx';
import { ActionButton } from '../../components/ui/action-button.tsx';
import { Input } from '../../components/ui/input.tsx';
import { Button } from '../../components/ui/button.tsx';

/** What the card opens on: a new event for a day, or an existing one. Null keeps it closed. */
export type EventDraft = { event: CalendarEvent; people?: string[] } | { day: string } | null;
export type RemovedEvent =
  | { id: string; title: string; kind: 'event' | 'series' }
  | { id: string; title: string; kind: 'occurrence'; day: string };

type Fields = {
  title: string;
  shift: boolean;
  person: string;
  place: string;
  people: string[];
  day: string;
  start: string;
  end: string;
  scope: 'day' | 'series' | null;
  repeat: boolean;
  rules: RuleRow[];
  every: number | null;
  date: DateRule;
  /** The monthly or yearly day was picked or saved, so "Dal" leaves it alone. */
  dateByHand: boolean;
  fromDay: string;
  untilDay: string;
  /** A new event already written whose participants then failed: the next save updates it. */
  savedId: string | null;
};
// One draft for the new event and one per edited event.
const drafts = createDraftStore<Kept<Fields>>();

/** A row of the editor as the server's `days` entry. */
function ruleDay({ key, start, end }: RuleRow, every: number | null, date: DateRule) {
  switch (ruleKind(every, date)) {
    case 'weekly':
      return { weekday: key, start, end };
    case 'cycle':
      return { offset: key, start, end };
    case 'monthly':
      return { monthDay: date?.monthDay, start, end };
    case 'yearly':
      return { month: date?.month ?? undefined, monthDay: date?.monthDay, start, end };
  }
}

async function replaceEventWithSeries<T>(
  createSeries: () => Promise<{ id: string }>,
  removeEvent: () => Promise<T>,
  rollbackSeries: (id: string) => Promise<unknown>,
) {
  const created = await createSeries();
  try {
    await removeEvent();
  } catch (error) {
    await rollbackSeries(created.id);
    throw error;
  }
}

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
    if (draft && !('event' in draft)) dropEmptied(drafts, 'new', ['title', 'person']);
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

// Its own component so its view state starts fresh every time the dialog opens on something.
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

  const openedDay = editing?.day ?? ('day' in draft ? draft.day : today);
  const form = useFieldDraft<Fields>(drafts, editing?.id ?? 'new', {
    title: editing?.title ?? '',
    shift: editing?.kind === 'shift',
    person: editing?.person ?? '',
    place: editing?.place ?? '',
    people: loadedPeople ?? [],
    day: openedDay,
    start: editing?.start ?? '',
    end: editing?.end ?? '',
    scope: editing?.seriesId ? null : 'day',
    repeat: false,
    rules: [],
    every: null,
    date: null,
    dateByHand: false,
    fromDay: openedDay,
    untilDay: '',
    savedId: editing?.id ?? null,
  });
  const {
    title,
    shift,
    person,
    place,
    day,
    start,
    end,
    scope,
    repeat,
    rules,
    every,
    date,
    dateByHand,
    fromDay,
    untilDay,
  } = form.fields;
  const withPeople = form.fields.people;
  const [showPlace, setShowPlace] = useState(!!place);
  const [confirmedPeople, setConfirmedPeople] = useState<string[] | null>(draftPeople ?? null);
  const [withOpenChoice, setWithOpenChoice] = useState<boolean | null>(draftPeople ? draftPeople.length > 0 : null);
  const [withError, setWithError] = useState(false);
  const withInputRef = useRef<HTMLInputElement>(null);
  const placeInputRef = useRef<HTMLInputElement>(null);
  const focusWithRef = useRef(false);
  const focusPlaceRef = useRef(false);
  const savingRef = useRef(false);
  useEffect(() => onWide(repeat), [repeat, onWide]);

  const savedPeople = confirmedPeople ?? loadedPeople ?? [];
  const showWith = withOpenChoice ?? (withPeople.length > 0 || !!loadedPeople?.length);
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

  // The rule of the occurrence being opened, said in words; the editor says it itself once the series is being edited.
  const occurrenceRule = repeat ? null : daysRuleLabel(editing?.series?.days);

  function chooseScope(next: 'day' | 'series') {
    const series = editing?.series;
    if (next === 'series' && series) {
      form.change({
        scope: next,
        title: series.title,
        shift: series.kind === 'shift',
        person: series.person ?? '',
        every: series.every ?? null,
        dateByHand: series.days[0]?.monthDay !== undefined,
        date:
          series.days[0]?.monthDay === undefined
            ? null
            : { month: series.days[0].month ?? null, monthDay: series.days[0].monthDay },
        rules: series.days.flatMap(({ weekday, offset, monthDay, start, end }) => {
          const key = monthDay === undefined ? (series.every ? offset : weekday) : 0;
          return key === undefined ? [] : [{ key, start, end }];
        }),
        fromDay: series.fromDay,
        untilDay: series.untilDay ?? '',
        repeat: true,
      });
    } else {
      form.change({
        scope: next,
        title: editing?.title ?? '',
        shift: editing?.kind === 'shift',
        person: editing?.person ?? '',
        start: editing?.start ?? '',
        end: editing?.end ?? '',
        repeat: false,
      });
    }
  }
  function changeFromDay(next: string) {
    form.change({ fromDay: next });
    if (date && !dateByHand && next) form.change({ date: dateFrom(next, date.month !== null) });
  }
  function changeRepeat(value: boolean) {
    form.change({ repeat: value });
    if (value && !rules.length)
      form.change({
        rules: [{ key: new Date(`${day}T00:00:00Z`).getUTCDay() || 7, start: start || null, end: end || null }],
      });
    if (value) changeFromDay(day);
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
    async function runSave() {
      if (repeat) {
        const series = {
          title: input.title,
          kind: input.kind,
          person: input.person,
          days: rules.map((row) => ruleDay(row, every, date)),
          every,
          fromDay,
          untilDay: untilDay || null,
        };
        if (editing?.seriesId && scope === 'series')
          await actions.updateSeries.mutateAsync({ id: editing.seriesId, ...series });
        else if (editing)
          await replaceEventWithSeries(
            () => actions.addSeries.mutateAsync(series),
            () => actions.remove.mutateAsync({ id: editing.id }),
            (id) => actions.removeSeries.mutateAsync({ id }),
          );
        else await actions.addSeries.mutateAsync(series);
      } else if (editing?.seriesId && editing.seriesDay) {
        await actions.editOccurrence.mutateAsync({
          seriesId: editing.seriesId,
          day: editing.seriesDay,
          fields: input,
        });
      } else {
        let eventId = form.fields.savedId;
        if (eventId) await actions.update.mutateAsync({ ...input, id: eventId });
        else {
          const created = await actions.add.mutateAsync(input);
          eventId = created.id;
          form.change({ savedId: eventId });
        }
        const nextPeople = shift ? [] : withPeople;
        if (canEditWith && !sameNameList(nextPeople, savedPeople)) {
          const savedWith = await actions.setWith.mutateAsync({ id: eventId, people: nextPeople }).then(
            () => true,
            () => false,
          );
          if (!savedWith) {
            setWithError(true);
            return;
          }
          setConfirmedPeople(nextPeople);
        }
      }
      onSaved(day);
      onClose();
      form.clear();
    }
    await runSave()
      .catch(() => {
        // The error line below says it; the draft stays.
      })
      .finally(() => {
        savingRef.current = false;
      });
  }
  async function remove() {
    if (!editing || scope === null) return;
    const current = editing;
    async function attempt() {
      if (current.seriesId && scope === 'series') {
        await actions.removeSeries.mutateAsync({ id: current.seriesId });
        onRemoved({ id: current.seriesId, title: current.title, kind: 'series' });
      } else if (current.seriesId && current.seriesDay) {
        await actions.editOccurrence.mutateAsync({ seriesId: current.seriesId, day: current.seriesDay, fields: null });
        onRemoved({ id: current.seriesId, day: current.seriesDay, title: current.title, kind: 'occurrence' });
      } else {
        await actions.remove.mutateAsync({ id: current.id });
        onRemoved({ id: current.id, title: current.title, kind: 'event' });
      }
      onClose();
      form.clear();
    }
    await attempt().catch(() => {
      /* The error line keeps the draft open. */
    });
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

  return (
    <div className="flex flex-col gap-md">
      {editing?.seriesId && (
        <div className="flex flex-col gap-xs">
          {occurrenceRule && <p className="text-label">{occurrenceRule}</p>}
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
      <Switch label={m.calendar_event_shift()} checked={shift} onCheckedChange={(shift) => form.change({ shift })} />
      <label className="flex flex-col gap-xs">
        <span className="text-label text-muted-foreground">
          {shift ? m.calendar_event_person() : m.calendar_event_title()}
        </span>
        <Input
          key={shift ? 'person' : 'title'}
          data-initial-focus=""
          value={shift ? person : title}
          maxLength={shift ? 60 : 120}
          onChange={(event) => form.change(shift ? { person: event.target.value } : { title: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void save();
            }
          }}
        />
      </label>
      {!repeat && (
        <DayField
          label={m.calendar_event_day()}
          name={m.calendar_pick_day()}
          value={day}
          onValueChange={(day) => form.change({ day })}
        />
      )}
      {!repeat && (
        <div className="flex gap-md">
          <label className="flex flex-1 flex-col gap-xs">
            <span className="text-label text-muted-foreground">{m.calendar_event_start()}</span>
            <Input type="time" value={start} onChange={(event) => form.change({ start: event.target.value })} />
          </label>
          <label className="flex flex-1 flex-col gap-xs">
            <span className="text-label text-muted-foreground">{m.calendar_event_end()}</span>
            <Input
              type="time"
              value={end}
              aria-invalid={badTimes || undefined}
              onChange={(event) => form.change({ end: event.target.value })}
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
            onValueChange={(people) => form.change({ people })}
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
            <Button
              variant="ghost"
              onClick={() => {
                focusWithRef.current = true;
                setWithOpenChoice(true);
              }}
              className="-ml-md text-foreground!"
            >
              <PlusIcon className="size-icon-sm" aria-hidden />
              {m.calendar_event_with()}
            </Button>
          )}
          {showPlaceButton && (
            <Button
              variant="ghost"
              onClick={() => {
                focusPlaceRef.current = true;
                setShowPlace(true);
              }}
              className="-ml-md text-foreground!"
            >
              <PlusIcon className="size-icon-sm" aria-hidden />
              {m.calendar_event_place()}
            </Button>
          )}
        </div>
      )}
      {showExtras && showPlaceField && (
        <label className="flex flex-col gap-xs">
          <span className="text-label text-muted-foreground">{m.calendar_event_place()}</span>
          <Input
            ref={placeInputRef}
            value={place}
            maxLength={120}
            placeholder={m.calendar_event_place_placeholder()}
            onChange={(event) => form.change({ place: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void save();
              }
            }}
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
          date={date}
          onDate={(date, byHand) => form.change(byHand ? { date, dateByHand: true } : { date })}
          rows={rules}
          fromDay={fromDay}
          untilDay={untilDay}
          seed={{ start: start || null, end: end || null }}
          onEvery={(every) => form.change({ every })}
          onRows={(rules) => form.change({ rules })}
          onFromDay={changeFromDay}
          onUntilDay={(untilDay) => form.change({ untilDay })}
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
          <Button size="lg" disabled={!ready || pending} onClick={() => void save()}>
            {m.calendar_event_save()}
          </Button>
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
