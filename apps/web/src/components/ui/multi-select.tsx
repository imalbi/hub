// Hairline UI · multi-select · MIT License
// Copyright (c) 2026 Hairline UI · https://hairlineui.com/license#components

'use client';

import * as React from 'react';
import { createPortal } from 'react-dom';
import { PlusIcon, XIcon } from '@phosphor-icons/react';
import { Field, useFieldIds } from './field.tsx';
import { enterStyle, themeVars, useDismiss, useFloating, usePresence } from './floating.ts';
import { NumberRoll } from './number-roll.tsx';
import { TextMorph } from './text-morph.tsx';
import {
  EASE_OUT,
  INTERACTION_FOCUS,
  INTERACTION_PRESS,
  useInteractionReducedMotion,
} from './ui-interaction-motion.ts';

/* ─────────────────────────────────────────────────────────
 * MULTI-SELECT: several choices from a short list
 *
 *   pill     says what's chosen in words ("Design, Sales"); past
 *            two it keeps the first and a "+3" that rolls as the
 *            count moves; the words morph as you tick
 *   list     rises off the pill; each row's tick draws itself, the
 *            highlight glides between rows, and the list stays open
 *            while you pick several
 *   find     past seven options a filter field sits on top and
 *            narrows the rows as you type
 *   bulk     Select all / Clear, and a count that rolls
 *
 * For long or remote lists that you search first, use combobox.
 * ───────────────────────────────────────────────────────── */

export interface MultiOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

/** The words the control shows, in the caller's language (upstream: English). */
export interface MultiSelectCopy {
  filter: string;
  selectAll: string;
  selectNone: string;
  none: string;
  /** Label for the create row when `allowCreate` is set, e.g. `Crea "Clizia"`. */
  create?: (text: string) => string;
  /** Accessible label for removing a chip when `variant` is `'chips'`. */
  remove?: (label: string) => string;
}

export interface MultiSelectProps {
  copy: MultiSelectCopy;
  options: MultiOption[];
  value?: string[];
  defaultValue?: string[];
  onValueChange?: (value: string[]) => void;
  /** Shown above; also the accessible name. */
  label: string;
  hideLabel?: boolean;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  placeholder?: string;
  /** Show the filter field (defaults to more than seven options). */
  searchable?: boolean;
  /** How many labels the pill names before "+N". */
  maxShown?: number;
  /** `'pill'` (default) keeps the dropdown button; `'chips'` renders inline chips and a combobox input. */
  variant?: 'pill' | 'chips';
  /** Let the user add a typed value not present in `options` (chips variant only). */
  allowCreate?: boolean;
  /** Maximum number of chosen values (chips variant only). */
  maxItems?: number;
  /** Maximum character length of the typed input (chips variant only). */
  maxLength?: number;
  /** Ref forwarded to the combobox input (chips variant only). */
  inputRef?: React.RefObject<HTMLInputElement | null>;
  /** Called when Enter is pressed in chips mode with empty text and a closed list. */
  onSubmit?: () => void;
  id?: string;
  disabled?: boolean;
  className?: string;
}

function Tick({ on, reduced }: { on: boolean; reduced: boolean }) {
  return (
    <span
      className={`relative flex size-icon-sm shrink-0 items-center justify-center rounded-[5px] transition-[background-color,box-shadow] duration-200 ${on ? 'bg-primary text-primary-foreground' : 'bg-background shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--foreground)_22%,var(--border))]'}`}
    >
      <svg viewBox="0 0 16 16" fill="none" className="size-3">
        <path
          d="M3.5 8.5 6.5 11.5 12.5 4.5"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          pathLength={1}
          strokeDasharray={1}
          style={{
            strokeDashoffset: on ? 0 : 1,
            transition: reduced ? 'none' : `stroke-dashoffset ${on ? 260 : 120}ms ${EASE_OUT}`,
          }}
        />
      </svg>
    </span>
  );
}

export function MultiSelect(props: MultiSelectProps) {
  if (props.variant === 'chips') return <ChipsMultiSelect {...props} />;
  return <PillMultiSelect {...props} />;
}

type ChipRow =
  | { kind: 'option'; key: string; value: string; label: string }
  | { kind: 'create'; key: string; value: string; label: string };

/** 0 for the exact text, 1 for a label that starts with it, 2 for any other. */
function matchRank(label: string, needle: string) {
  const text = label.trim().toLowerCase();
  return text === needle ? 0 : text.startsWith(needle) ? 1 : 2;
}

function ChipsMultiSelect({
  options,
  value,
  defaultValue = [],
  onValueChange,
  copy,
  label,
  hideLabel,
  hint,
  error,
  placeholder,
  allowCreate = false,
  maxItems,
  maxLength,
  inputRef: externalInputRef,
  onSubmit,
  id,
  disabled,
  className = '',
}: MultiSelectProps) {
  const reduced = useInteractionReducedMotion();
  const ids = useFieldIds(id);
  const listId = React.useId();
  const [own, setOwn] = React.useState(defaultValue);
  const chosen = value ?? own;
  const [open, setOpen] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [activeIdx, setActiveIdx] = React.useState(-1);
  const [host, setHost] = React.useState<HTMLElement>(() => document.body);
  const [vars, setVars] = React.useState<React.CSSProperties>({});
  const [width, setWidth] = React.useState(240);
  const anchor = React.useRef<HTMLDivElement>(null);
  const surface = React.useRef<HTMLDivElement>(null);
  const localInputRef = React.useRef<HTMLInputElement>(null);
  const inputRef = externalInputRef ?? localInputRef;
  const atLimit = maxItems !== undefined && chosen.length >= maxItems;

  const trimmed = query.trim();
  const needle = trimmed.toLowerCase();
  const chosenLower = new Set(chosen.map((item) => item.trim().toLowerCase()));
  const optionRows: ChipRow[] = options
    .filter(
      (o) =>
        !o.disabled && !chosenLower.has(o.label.trim().toLowerCase()) && !chosenLower.has(o.value.trim().toLowerCase()),
    )
    .filter((o) => !needle || o.label.toLowerCase().includes(needle))
    // Enter takes the first row: a name that starts with the text comes before one that only contains it.
    .toSorted((a, b) => matchRank(a.label, needle) - matchRank(b.label, needle))
    .map((o) => ({ kind: 'option', key: `opt:${o.value}`, value: o.value, label: o.label }));
  const exactKnown = options.some((o) => o.label.trim().toLowerCase() === needle) || chosenLower.has(needle);
  const rows: ChipRow[] =
    allowCreate && trimmed && !exactKnown
      ? [
          ...optionRows,
          {
            kind: 'create',
            key: `create:${needle}`,
            value: trimmed,
            label: copy.create ? copy.create(trimmed) : trimmed,
          },
        ]
      : optionRows;

  const showList = open && !atLimit && rows.length > 0;
  const { mounted, shown } = usePresence(showList, 160);
  const place = useFloating({ open: mounted, anchor, floating: surface, side: 'bottom', align: 'start', offset: 6 });

  const commit = (next: string[]) => {
    if (value === undefined) setOwn(next);
    onValueChange?.(next);
  };
  const closeList = () => {
    setOpen(false);
    setActiveIdx(-1);
  };
  const addValue = (raw: string) => {
    const clean = raw.trim();
    if (!clean || atLimit) return;
    if (chosenLower.has(clean.toLowerCase())) {
      setQuery('');
      closeList();
      return;
    }
    commit([...chosen, clean]);
    setQuery('');
    closeList();
    inputRef.current?.focus();
  };
  const removeValue = (target: string) => {
    commit(chosen.filter((item) => item !== target));
  };
  const openList = () => {
    if (disabled || atLimit) return;
    setHost(anchor.current?.closest('dialog') ?? document.body);
    setOpen(true);
  };

  useDismiss(
    showList,
    (reason) => {
      closeList();
      if (reason === 'escape') inputRef.current?.focus();
    },
    [anchor, surface],
  );

  React.useLayoutEffect(() => {
    if (!mounted) return;
    setVars(themeVars(anchor.current));
    setWidth(Math.max(240, anchor.current?.offsetWidth ?? 0));
  }, [mounted]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        openList();
        setActiveIdx(rows.length > 0 ? (e.key === 'ArrowDown' ? 0 : rows.length - 1) : -1);
        return;
      }
      if (!rows.length) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActiveIdx((curr) => (curr < 0 ? (step > 0 ? 0 : rows.length - 1) : (curr + step + rows.length) % rows.length));
    } else if (e.key === 'Enter') {
      if (trimmed) {
        e.preventDefault();
        e.stopPropagation();
        const pick = rows[activeIdx >= 0 && activeIdx < rows.length ? activeIdx : 0];
        if (pick) addValue(pick.value);
        else {
          setQuery('');
          closeList();
        }
        return;
      }
      if (showList) {
        e.preventDefault();
        e.stopPropagation();
        if (activeIdx >= 0 && activeIdx < rows.length) addValue(rows[activeIdx].value);
        else closeList();
        return;
      }
      e.preventDefault();
      onSubmit?.();
    } else if (e.key === 'Backspace' && query === '' && chosen.length > 0) {
      e.preventDefault();
      removeValue(chosen[chosen.length - 1]);
    } else if (e.key === 'Escape' && showList) {
      e.preventDefault();
      e.stopPropagation();
      closeList();
    } else if (e.key === 'Tab') {
      closeList();
    }
  };

  return (
    <Field id={ids.id} label={hideLabel ? undefined : label} hint={hint} error={error} className={className}>
      {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- clicking the padded container focuses the combobox input inside // guard-private: allow lint rule names */}
      <div
        ref={anchor}
        onClick={() => {
          if (disabled) return;
          inputRef.current?.focus();
          if (!open) openList();
        }}
        className={`flex min-h-touch w-full flex-wrap items-center gap-xs rounded-md bg-muted px-sm py-xs text-body outline-2 transition-colors ${
          error ? 'outline-danger' : focused || showList ? 'outline-accent' : 'outline-transparent'
        } ${disabled ? 'cursor-default opacity-50' : 'cursor-text'}`}
      >
        {chosen.map((item) => {
          const text = options.find((o) => o.value === item)?.label ?? item;
          return (
            <span
              key={item}
              className="inline-flex min-h-lg max-w-full items-center gap-2xs rounded-full bg-background pr-2xs pl-xs text-caption text-foreground"
            >
              <span className="truncate">{text}</span>
              <button
                type="button"
                disabled={disabled}
                aria-label={copy.remove ? copy.remove(text) : text}
                onClick={(e) => {
                  e.stopPropagation();
                  removeValue(item);
                  inputRef.current?.focus();
                }}
                className={`flex size-md cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 ${INTERACTION_FOCUS}`}
              >
                <XIcon aria-hidden="true" className="size-xs" />
              </button>
            </span>
          );
        })}
        <input
          ref={inputRef}
          id={ids.id}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls={showList ? listId : undefined}
          aria-activedescendant={
            showList && activeIdx >= 0 && activeIdx < rows.length ? `${listId}-${activeIdx}` : undefined
          }
          aria-label={label}
          aria-describedby={error ? `${ids.id}-error` : hint ? `${ids.id}-hint` : undefined}
          disabled={disabled || atLimit}
          maxLength={maxLength}
          value={query}
          placeholder={chosen.length === 0 ? placeholder : undefined}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            // Text left in the field counts as Enter on the first row, or Save would lose it. Switching window is not leaving.
            const pick = rows[0];
            if (!trimmed || !pick || atLimit || !document.hasFocus()) return;
            commit([...chosen, pick.value]);
            setQuery('');
            closeList();
          }}
          onChange={(e) => {
            const next = e.target.value;
            setQuery(next);
            openList();
            setActiveIdx(next.trim() ? 0 : -1);
          }}
          onKeyDown={handleKeyDown}
          // Room to type only while typing, or an empty input would wrap onto a row of its own.
          style={{ minWidth: query ? '6rem' : '1rem' }}
          className="h-lg flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-muted-foreground/70"
        />
      </div>
      {mounted &&
        createPortal(
          <div
            ref={surface}
            data-floating-layer=""
            className="fixed top-0 left-0 z-[55] max-h-[min(360px,70dvh)] overflow-y-auto overscroll-contain rounded-[16px] bg-background p-2xs text-foreground shadow-[0_0_0_1px_var(--border),0_12px_32px_rgb(0_0_0/0.35)]"
            style={{
              ...vars,
              width,
              left: place.x,
              top: place.y,
              transformOrigin: place.origin,
              ...enterStyle(shown, place.side, reduced),
            }}
          >
            {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- themed listbox controlled by the combobox input */}
            <div id={listId} role="listbox" aria-label={label}>
              {rows.map((row, idx) => {
                const selected = idx === activeIdx;
                return (
                  // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- the combobox input owns the keyboard // guard-private: allow lint rule names
                  <div
                    key={row.key}
                    id={`${listId}-${idx}`}
                    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- listbox option controlled by the combobox input
                    role="option"
                    aria-selected={selected}
                    onPointerMove={() => activeIdx !== idx && setActiveIdx(idx)}
                    onPointerDown={(e) => {
                      e.preventDefault();
                      addValue(row.value);
                    }}
                    className={`flex min-h-touch cursor-pointer items-center gap-xs rounded-[12px] px-sm text-label select-none ${
                      selected ? 'bg-muted' : ''
                    }`}
                  >
                    {row.kind === 'create' && <PlusIcon aria-hidden="true" className="size-icon-sm shrink-0" />}
                    <span className="truncate">{row.label}</span>
                  </div>
                );
              })}
            </div>
          </div>,
          host,
        )}
    </Field>
  );
}

function PillMultiSelect({
  options,
  value,
  defaultValue = [],
  onValueChange,
  copy,
  label,
  hideLabel,
  hint,
  error,
  placeholder,
  searchable,
  maxShown = 2,
  id,
  disabled,
  className = '',
}: MultiSelectProps) {
  const reduced = useInteractionReducedMotion();
  const ids = useFieldIds(id);
  const listId = React.useId();
  const [own, setOwn] = React.useState(defaultValue);
  const chosen = value ?? own;
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [active, setActive] = React.useState<string | null>(null);
  const [mark, setMark] = React.useState<{ y: number; h: number } | null>(null);
  const anchor = React.useRef<HTMLDivElement>(null);
  const surface = React.useRef<HTMLDivElement>(null);
  const list = React.useRef<HTMLDivElement>(null);
  const { mounted, shown } = usePresence(open, 180);
  const place = useFloating({ open: mounted, anchor, floating: surface, side: 'bottom', align: 'start', offset: 6 });
  const [vars, setVars] = React.useState<React.CSSProperties>({});
  const [width, setWidth] = React.useState(240);
  const find = searchable ?? options.length > 7;

  const visible = options.filter((o) => o.label.toLowerCase().includes(query.trim().toLowerCase()));
  const pickable = visible.filter((o) => !o.disabled);

  const commit = (next: string[]) => {
    // Keep the options' own order, whatever order they were ticked in.
    const ordered = options.map((o) => o.value).filter((v) => next.includes(v));
    if (value === undefined) setOwn(ordered);
    onValueChange?.(ordered);
  };
  const flip = (v: string) => commit(chosen.includes(v) ? chosen.filter((x) => x !== v) : [...chosen, v]);

  const close = (refocus: boolean) => {
    setOpen(false);
    setQuery('');
    if (refocus) document.getElementById(ids.id)?.focus();
  };
  useDismiss(open, (reason) => close(reason === 'escape'), [anchor, surface]);

  React.useLayoutEffect(() => {
    if (!mounted) return;
    setVars(themeVars(anchor.current));
    setWidth(Math.max(240, anchor.current?.offsetWidth ?? 0));
  }, [mounted]);

  React.useEffect(() => {
    if (!open || !shown) return;
    (find ? surface.current?.querySelector<HTMLElement>('input') : list.current)?.focus({ preventScroll: true });
  }, [open, shown, find]);

  React.useLayoutEffect(() => {
    const l = list.current;
    if (!l) return;
    const measure = () => {
      const el = active ? l.querySelector<HTMLElement>(`[data-option="${CSS.escape(active)}"]`) : null;
      setMark((p) =>
        el
          ? p && p.y === el.offsetTop && p.h === el.offsetHeight
            ? p
            : { y: el.offsetTop, h: el.offsetHeight }
          : null,
      );
      el?.scrollIntoView({ block: 'nearest' });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(l);
    return () => ro.disconnect();
  }, [active, query, mounted]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = pickable.findIndex((o) => o.value === active);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next =
        pickable[e.key === 'ArrowDown' ? (i + 1) % pickable.length : (i - 1 + pickable.length) % pickable.length];
      if (next) setActive(next.value);
    } else if ((e.key === 'Enter' || (e.key === ' ' && !find)) && i >= 0) {
      e.preventDefault();
      flip(pickable[i].value);
    } else if (e.key === 'Tab') close(false);
  };

  const names = options.filter((o) => chosen.includes(o.value)).map((o) => o.label);
  const extra = Math.max(0, names.length - maxShown);
  const summary = names.slice(0, maxShown).join(', ');
  const allOn = pickable.length > 0 && pickable.every((o) => chosen.includes(o.value));

  return (
    <Field id={ids.id} label={hideLabel ? undefined : label} hint={hint} error={error} className={className}>
      <div ref={anchor}>
        <button
          id={ids.id}
          type="button"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-label={`${label}: ${names.length ? names.join(', ') : copy.none}`}
          aria-describedby={error ? `${ids.id}-error` : hint ? `${ids.id}-hint` : undefined}
          onClick={() => (open ? close(false) : (setActive(null), setOpen(true)))}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive(pickable[0]?.value ?? null);
              setOpen(true);
            }
          }}
          className={`flex h-touch w-full cursor-pointer items-center gap-xs rounded-full bg-background pr-sm pl-md text-left text-body shadow-[inset_0_0_0_1px_var(--border)] transition-[box-shadow,background-color] duration-200 hover:bg-accent/40 disabled:cursor-default disabled:opacity-50 sm:text-label ${
            error
              ? 'shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--color-red-500)_55%,transparent)]'
              : open
                ? 'shadow-[inset_0_0_0_1px_var(--ring),0_0_0_3px_color-mix(in_oklab,var(--ring)_16%,transparent)]'
                : ''
          } ${INTERACTION_FOCUS}`}
        >
          <span className={`min-w-0 flex-1 truncate ${names.length ? 'text-foreground' : 'text-muted-foreground/70'}`}>
            <TextMorph>{names.length ? summary : (placeholder ?? '')}</TextMorph>
          </span>
          <span
            className="grid shrink-0"
            style={{
              gridTemplateColumns: extra ? '1fr' : '0fr',
              opacity: extra ? 1 : 0,
              transition: reduced ? 'none' : `grid-template-columns 320ms ${EASE_OUT}, opacity 200ms ${EASE_OUT}`,
            }}
          >
            <span className="min-w-0 overflow-hidden">
              <span className="block rounded-full bg-muted px-xs text-caption text-muted-foreground tabular-nums">
                +<NumberRoll value={Math.max(1, extra)} />
              </span>
            </span>
          </span>
          <svg
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
            className="size-icon-sm shrink-0 text-muted-foreground"
            style={{
              transform: open ? 'rotate(180deg)' : 'none',
              transition: reduced ? 'none' : `transform 380ms ${EASE_OUT}`,
            }}
          >
            <path
              d="M4 6l4 4 4-4"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>
      {mounted &&
        createPortal(
          // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- the wrapper only forwards a press to the field it holds; the field itself is focusable
          <div
            ref={surface}
            onKeyDown={onKeyDown}
            className="fixed top-0 left-0 z-[55] flex max-h-[min(360px,70dvh)] flex-col overflow-hidden rounded-[16px] bg-background text-foreground shadow-[0_0_0_1px_var(--border)]"
            style={{
              ...vars,
              width,
              left: place.x,
              top: place.y,
              transformOrigin: place.origin,
              ...enterStyle(shown, place.side, reduced),
            }}
          >
            {find && (
              <div className="border-b border-border p-[0.375rem]">
                <input
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setActive(null);
                  }}
                  placeholder={copy.filter}
                  aria-label={`${label}: ${copy.filter}`}
                  aria-controls={listId}
                  className="h-[2rem] w-full rounded-full bg-muted/60 px-sm text-[16px] outline-none placeholder:text-muted-foreground/70 sm:text-[13px]"
                />
              </div>
            )}
            <div
              ref={list}
              id={listId}
              // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a themed, animated widget: the native tag cannot follow the theme or hold the drawn parts
              role="listbox"
              aria-multiselectable="true"
              aria-label={label}
              aria-activedescendant={active ? `${listId}-${active}` : undefined}
              tabIndex={find ? -1 : 0}
              onPointerLeave={() => setActive(null)}
              className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain p-2xs outline-none"
            >
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-2xs top-0 rounded-[10px] bg-accent"
                style={{
                  transform: `translateY(${mark?.y ?? 0}px)`,
                  height: mark?.h ?? 0,
                  opacity: mark ? 1 : 0,
                  transition: reduced
                    ? 'opacity 120ms'
                    : `transform 220ms ${EASE_OUT}, height 220ms ${EASE_OUT}, opacity 160ms ${EASE_OUT}`,
                }}
              />
              {visible.map((o) => {
                const on = chosen.includes(o.value);
                return (
                  // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- the combobox input owns the keyboard (arrows and Enter pick a row) // guard-private: allow lint rule names
                  <div
                    key={o.value}
                    id={`${listId}-${o.value}`}
                    data-option={o.value}
                    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a themed, animated widget: the native tag cannot follow the theme or hold the drawn parts
                    role="option"
                    aria-selected={on}
                    aria-disabled={o.disabled || undefined}
                    onPointerMove={() => !o.disabled && active !== o.value && setActive(o.value)}
                    onClick={() => !o.disabled && flip(o.value)}
                    className={`relative flex min-h-[2rem] items-center gap-[0.625rem] rounded-[10px] px-[0.625rem] py-[0.375rem] text-[13px] select-none ${o.disabled ? 'cursor-default opacity-40' : 'cursor-pointer'}`}
                  >
                    <Tick on={on} reduced={reduced} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-foreground">{o.label}</span>
                      {o.description && (
                        <span className="truncate text-[12px] text-muted-foreground">{o.description}</span>
                      )}
                    </span>
                  </div>
                );
              })}
              {!visible.length && (
                <p className="px-[0.625rem] py-sm text-[13px] text-muted-foreground">Nothing matches “{query}”.</p>
              )}
            </div>
            <div className="flex items-center justify-between gap-xs border-t border-border px-[0.375rem] py-[0.375rem]">
              <span className="pl-xs text-[12px] text-muted-foreground tabular-nums" aria-live="polite">
                <NumberRoll value={chosen.length} /> selected
              </span>
              <span className="flex gap-2xs">
                <button
                  type="button"
                  onClick={() =>
                    commit(
                      allOn
                        ? chosen.filter((v) => !pickable.some((o) => o.value === v))
                        : [...new Set([...chosen, ...pickable.map((o) => o.value)])],
                    )
                  }
                  className={`h-[1.75rem] cursor-pointer rounded-full px-[0.625rem] text-[12.5px] font-medium text-foreground hover:bg-accent ${INTERACTION_PRESS} ${INTERACTION_FOCUS}`}
                >
                  <TextMorph>{allOn ? copy.selectNone : copy.selectAll}</TextMorph>
                </button>
                <button
                  type="button"
                  onClick={() => close(true)}
                  className={`h-[1.75rem] cursor-pointer rounded-full bg-primary px-sm text-[12.5px] font-medium text-primary-foreground hover:bg-primary/90 ${INTERACTION_PRESS} ${INTERACTION_FOCUS}`}
                >
                  Done
                </button>
              </span>
            </div>
          </div>,
          document.body,
        )}
    </Field>
  );
}

export default MultiSelect;
