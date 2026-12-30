import { CalendarBlankIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/ui/button.tsx';
import { ButtonGroup } from '../../components/ui/button-group.tsx';
import { Calendar } from '../../components/ui/calendar.tsx';
import { Chip } from '../../components/chip.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import { useTRPC } from '../../lib/trpc.ts';
import { createDraftStore } from '../../lib/drafts.ts';
import type { CurrentRecord } from '../../lib/current-record.ts';
import { dropEmptied, useFieldDraft, type Kept } from '../calendar/field-draft.ts';
import { m } from '../../paraglide/messages.js';
import { addDays, localDay } from '../../lib/day.ts';
import { parseDay } from '../../lib/parse-day.ts';
import { laterDay } from './days.ts';
import { closeCapture, useNotesUi } from './store.ts';
import { Input } from '../../components/ui/input.tsx';
import { Textarea } from '../../components/ui/textarea.tsx';

type When = 'today' | 'tomorrow' | 'other';

// Late in the day a note is almost always for the next one.
const EVENING_HOUR = 18;

type Fields = { text: string; when: When; picked: string; about: CurrentRecord | null };
const drafts = createDraftStore<Kept<Fields>>();

/** The card to type a post-it in: Invio saves, Esc closes. Mounted once by the desk shell. */
export function NoteCapture() {
  const { capturing, text, editing } = useNotesUi();
  return (
    <Dialog
      open={capturing}
      onOpenChange={(next) => {
        if (next) return;
        if (text === undefined && !editing) dropEmptied(drafts, 'new', ['text']);
        closeCapture();
      }}
      title={editing ? m.notes_edit_title() : m.notes_new()}
      size="sm"
      className="bg-surface"
    >
      {capturing && <CaptureForm />}
    </Dialog>
  );
}

// Its own component so its view state starts fresh every time the dialog mounts.
function CaptureForm() {
  const trpc = useTRPC();
  const add = useMutation(trpc.notes.add.mutationOptions({ meta: { inlineError: true } }));
  const edit = useMutation(trpc.notes.edit.mutationOptions({ meta: { inlineError: true } }));
  const [today] = useState(() => localDay(new Date()));
  const [hour] = useState(() => new Date().getHours());
  const { day: preset, about: initialAbout, forDay, text: initialText, editing } = useNotesUi();
  const tomorrow = addDays(today, 1);
  const initialWhen: When = editing
    ? editing.forDay === today
      ? 'today'
      : editing.forDay === tomorrow
        ? 'tomorrow'
        : 'other'
    : forDay
      ? 'other'
      : (preset ?? (hour >= EVENING_HOUR ? 'tomorrow' : 'today'));
  const defaults: Fields = {
    text: editing ? editing.text : (initialText ?? ''),
    when: initialWhen,
    picked: editing ? editing.forDay : (forDay ?? addDays(today, 2)),
    about: editing ? (editing.about ?? null) : (initialAbout ?? null),
  };
  const draftForm = useFieldDraft<Fields>(drafts, 'new', defaults);
  // Keep quoted/edited captures in local state so an unsaved manual draft in `drafts` is never overwritten or dropped.
  const [localFields, setLocalFields] = useState<Fields>(defaults);
  const form =
    initialText === undefined && !editing
      ? draftForm
      : {
          fields: localFields,
          change: (changes: Partial<Fields>) => setLocalFields((prev) => ({ ...prev, ...changes })),
          clear: () => setLocalFields(defaults),
        };
  const { text, when, picked, about } = form.fields;
  const [choosing, setChoosing] = useState(false);
  const [typedDay, setTypedDay] = useState('');
  const [unknownDay, setUnknownDay] = useState(false);
  function pick(next: string) {
    form.change({ picked: next, when: 'other' });
    setChoosing(false);
    setTypedDay('');
    setUnknownDay(false);
  }
  function readTypedDay() {
    const next = parseDay(typedDay, today);
    if (next && next >= today) pick(next);
    else setUnknownDay(true);
  }
  const day = when === 'today' ? today : when === 'tomorrow' ? tomorrow : picked;
  const ready = text.trim().length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(day);
  const saving = editing ? edit.isPending : add.isPending;
  const saveFailed = editing ? edit.isError : add.isError;

  async function save() {
    if (!ready || saving) return;
    const nextAbout = about ? { ...about, title: about.title.slice(0, 200) } : undefined;
    const editAbout = about ? nextAbout : null;
    try {
      if (editing) {
        await edit.mutateAsync({
          id: editing.id,
          text,
          forDay: day,
          about: editAbout,
        });
      } else {
        await add.mutateAsync({
          text,
          forDay: day,
          about: nextAbout,
        });
      }
      closeCapture();
      form.clear();
    } catch {
      // The error line below says it; the draft stays.
    }
  }
  const chooseDay = (day: 'today' | 'tomorrow') => {
    form.change({ when: day });
    setChoosing(false);
  };
  const toggleChoosing = () => setChoosing((open) => !open);
  return (
    <div className="flex flex-col gap-md">
      {about && (
        <div className="self-start">
          <Chip label={m.notes_about({ title: about.title })} onRemove={() => form.change({ about: null })} />
        </div>
      )}
      <div className="flex flex-col gap-xs">
        <Textarea
          data-initial-focus=""
          aria-label={m.notes_text()}
          minRows={3}
          showCount={false}
          maxLength={280}
          value={text}
          onChange={(event) => form.change({ text: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void save();
            }
          }}
        />
      </div>
      <div className="flex items-center justify-between gap-md">
        <ButtonGroup
          label={m.notes_for()}
          collapseLabels={false}
          items={[
            { id: 'today', label: m.notes_today(), active: when === 'today', onClick: () => chooseDay('today') },
            {
              id: 'tomorrow',
              label: m.notes_tomorrow(),
              active: when === 'tomorrow',
              onClick: () => chooseDay('tomorrow'),
            },
            when === 'other'
              ? { id: 'other', label: laterDay(picked, today, true), active: true, onClick: toggleChoosing }
              : {
                  id: 'other',
                  label: m.notes_pick_day(),
                  icon: <CalendarBlankIcon className="size-icon-sm" />,
                  iconOnly: true,
                  active: false,
                  onClick: toggleChoosing,
                },
          ]}
        />
        {editing ? (
          <Button size="md" disabled={!ready || saving} onClick={() => void save()}>
            {m.notes_save()}
          </Button>
        ) : (
          <p className="text-caption text-muted-foreground">{m.notes_save_hint()}</p>
        )}
      </div>
      {choosing && (
        <div className="flex flex-col gap-sm rounded-md border border-border p-sm">
          <label className="flex flex-col gap-2xs">
            <span className="text-caption text-muted-foreground">{m.notes_type_day()}</span>
            <Input
              value={typedDay}
              placeholder={m.notes_type_day_placeholder()}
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
            />
            {unknownDay && (
              <span role="alert" className="text-caption text-danger">
                {m.notes_day_unknown()}
              </span>
            )}
          </label>
          <Calendar
            value={when === 'other' ? picked : null}
            onValueChange={pick}
            min={today}
            previousLabel={m.notes_month_previous()}
            nextLabel={m.notes_month_next()}
          />
        </div>
      )}
      {saveFailed && (
        <p role="alert" className="text-caption text-danger">
          {m.notes_error()}
        </p>
      )}
    </div>
  );
}
