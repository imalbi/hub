import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { ButtonGroup } from '../components/ui/button-group.tsx';
import { Input } from '../components/ui/input.tsx';
import { createDraftStore } from '../lib/drafts.ts';
import { useTRPC } from '../lib/trpc.ts';
import { useFieldDraft, type Kept } from '../modules/calendar/field-draft.ts';
import { m } from '../paraglide/messages.js';
import { contrastFailures } from './contrast.ts';
import { hueOf, textRatio, type Mode } from './derive.ts';
import { hueOfTheme, isHandMade, valuesFor } from './editor-state.ts';
import { useTheme } from './theme.tsx';
import type { ThemeValues } from './themes.ts';

export type Draft = { id?: number; name: string; base: string; values: ThemeValues };

declare global {
  interface Window {
    /** Not in TypeScript's DOM library; only some browsers have it, and only on secure origins. */
    EyeDropper?: new () => { open: () => Promise<{ sRGBHex: string }> };
  }
}

// The hues of the approved board.
const readyColors = [
  { hue: 25, label: m.theme_colour_coral },
  { hue: 75, label: m.theme_colour_amber },
  { hue: 145, label: m.theme_colour_green },
  { hue: 190, label: m.theme_colour_teal },
  { hue: 235, label: m.theme_colour_blue },
  { hue: 295, label: m.theme_colour_violet },
  { hue: 350, label: m.theme_colour_rose },
];

const rest = [
  { fill: 'bg-background', label: m.theme_rest_background },
  { fill: 'bg-surface', label: m.theme_rest_surface },
  { fill: 'bg-surface-raised', label: m.theme_rest_raised },
  { fill: 'bg-foreground', label: m.theme_rest_text },
  { fill: 'bg-muted-foreground', label: m.theme_rest_secondary },
  { fill: 'bg-accent', label: m.theme_rest_accent },
];

const quietButton =
  'min-h-touch rounded-full border border-border px-lg text-label hover:bg-muted focus-visible:outline focus-visible:outline-accent';

// The typed name waits through Esc; a save and Annulla give it up.
const nameDrafts = createDraftStore<Kept<{ name: string }>>();

/** The maker of a custom theme, one colour plus dark or light, drawn in the side sheet; every change shows behind it. */
export function ThemeEditor({
  draft,
  onSaved,
  onCancel,
}: {
  draft: Draft;
  onSaved: (id: number, saved: { name: string; values: ThemeValues }) => void;
  onCancel: () => void;
}) {
  const trpc = useTRPC();
  const { setDraft } = useTheme();
  const save = useMutation(trpc.theme.save.mutationOptions());
  const form = useFieldDraft(nameDrafts, `${draft.id ?? 'new'}-${draft.base}`, { name: draft.name });
  const { name } = form.fields;
  // The stored values as they are until the colour or the mode moves, so saving a new name changes nothing else.
  const [values, setValues] = useState(draft.values);
  const [grey, setGrey] = useState(false);
  const formId = useId();
  const failing = contrastFailures(values.colors).length > 0;
  const handMade = isHandMade(values);
  const hue = hueOfTheme(values);

  function change(mode: Mode, nextHue: number) {
    const next = valuesFor(mode, nextHue);
    setGrey(false);
    setValues(next);
    setDraft(next);
  }

  async function pickFromScreen(EyeDropper: NonNullable<Window['EyeDropper']>) {
    let hex: string;
    try {
      ({ sRGBHex: hex } = await new EyeDropper().open());
    } catch {
      return; // cancelled
    }
    const picked = hueOf(hex);
    if (picked === null) setGrey(true);
    else change(values.mode, Math.round(picked));
  }

  const { EyeDropper } = window;

  return (
    <form
      aria-labelledby={formId}
      className="flex h-full flex-col md:rounded-xl md:border md:border-border md:bg-surface md:shadow-lg"
      onSubmit={(event) => {
        event.preventDefault();
        if (failing) return;
        save.mutate(
          { id: draft.id, name, base: draft.base, values },
          {
            onSuccess: ({ id }) => {
              form.clear();
              onSaved(id, { name, values });
            },
          },
        );
      }}
    >
      <header className="px-xl pt-xl pb-md">
        <h3 id={formId} className="text-title">
          {draft.id === undefined ? m.theme_editor_new() : m.theme_editor_edit()}
        </h3>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-md overflow-y-auto px-xl pb-md">
        {handMade && <p className="text-label text-muted-foreground">{m.theme_hand_made()}</p>}
        <section className="flex flex-col gap-sm">
          <h4 className="text-label text-muted-foreground">{m.theme_colour()}</h4>
          <input
            type="range"
            min={0}
            max={359}
            value={hue}
            aria-label={m.theme_colour()}
            aria-valuetext={`${hue}°`}
            onChange={(event) => change(values.mode, Number(event.target.value))}
            ref={(input) => input?.style.setProperty('--hue', String(hue))}
            className="hue-range w-full shrink-0 cursor-pointer rounded-full focus-visible:outline focus-visible:outline-accent"
          />
          <div role="radiogroup" aria-label={m.theme_colour_ready()} className="flex flex-wrap gap-sm">
            {readyColors.map((ready) => (
              <label
                key={ready.hue}
                // The ring of the chosen one: an outline, so the dot keeps its size.
                className="size-xl cursor-pointer rounded-full outline-offset-2 has-checked:outline-2 has-checked:outline-foreground has-checked:outline-solid has-focus-visible:outline has-focus-visible:outline-accent"
                style={{ background: `oklch(0.78 0.13 ${ready.hue})` }}
              >
                <input
                  type="radio"
                  name="colour"
                  aria-label={ready.label()}
                  // A hand-made theme has none checked, so that any of them can still be chosen.
                  checked={!handMade && hue === ready.hue}
                  onChange={() => change(values.mode, ready.hue)}
                  className="sr-only"
                />
              </label>
            ))}
          </div>
          {EyeDropper && (
            <button
              type="button"
              onClick={() => void pickFromScreen(EyeDropper)}
              className="min-h-touch self-start rounded-full bg-muted px-lg text-label hover:opacity-80 focus-visible:outline focus-visible:outline-accent"
            >
              {m.theme_eyedropper()}
            </button>
          )}
          <p aria-live="polite" className="text-label text-danger empty:hidden">
            {grey ? m.theme_eyedropper_grey() : ''}
          </p>
        </section>

        <section className="flex flex-col gap-sm">
          <h4 className="text-label text-muted-foreground">{m.theme_rest()}</h4>
          <ul className="flex gap-xs">
            {rest.map(({ fill, label }) => (
              <li key={fill} className="flex flex-auto flex-col items-center gap-2xs">
                <span aria-hidden className={`h-2xl w-full rounded-md border border-border ${fill}`} />
                <span className="text-caption text-muted-foreground">{label()}</span>
              </li>
            ))}
          </ul>
        </section>

        <div className="flex flex-wrap items-center justify-between gap-sm">
          <ButtonGroup
            label={m.theme_mode()}
            collapseLabels={false}
            items={(['dark', 'light'] as const).map((mode) => ({
              id: mode,
              label: mode === 'dark' ? m.theme_mode_dark() : m.theme_mode_light(),
              active: values.mode === mode,
              onClick: () => {
                if (mode !== values.mode) change(mode, hue);
              },
            }))}
          />
          <p aria-live="polite" className={`text-label ${failing ? 'text-danger' : 'text-muted-foreground'}`}>
            {failing
              ? m.theme_unreadable()
              : m.theme_readable({
                  ratio: textRatio(values.colors).toLocaleString('it', {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  }),
                })}
          </p>
        </div>
        {save.isError && (
          <p role="alert" className="text-caption text-danger">
            {m.theme_save_failed()}
          </p>
        )}
      </div>
      <footer className="flex gap-sm border-t border-border px-xl py-md">
        <Input
          value={name}
          required
          maxLength={40}
          aria-label={m.theme_name()}
          onChange={(event) => form.change({ name: event.target.value })}
          className="min-w-0 flex-1"
        />
        <button
          type="button"
          onClick={() => {
            form.clear();
            onCancel();
          }}
          className={quietButton}
        >
          {m.theme_cancel()}
        </button>
        <button
          type="submit"
          disabled={failing || save.isPending || !name.trim()}
          className="min-h-touch rounded-full bg-primary px-lg text-label text-primary-foreground hover:opacity-80 focus-visible:outline focus-visible:outline-accent disabled:opacity-60"
        >
          {m.theme_save()}
        </button>
      </footer>
    </form>
  );
}
