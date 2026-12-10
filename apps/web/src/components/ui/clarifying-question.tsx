// Hairline UI components, MIT License. Copyright (c) 2026 Hairline UI.
// https://hairlineui.com/license#components
'use client';

import * as React from 'react';
import { ArrowUpIcon } from '@phosphor-icons/react';
import { NumberRoll } from './number-roll.tsx';
import { TextMorph } from './text-morph.tsx';
import { INTERACTION_FOCUS, interactionIcon, useInteractionReducedMotion } from './ui-interaction-motion.ts';

export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface QuestionAnswer {
  ids: string[];
  labels: string[];
  other?: string;
}

export interface ClarifyingQuestionLabels {
  waiting?: string;
  skip?: string;
  continueLabel?: string;
  typeAnswer?: string;
  sendAnswer?: string;
  skippedPrefix?: string;
  otherLabel?: string;
}

export interface ClarifyingQuestionProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'onSubmit'> {
  question: string;
  detail?: string;
  options: QuestionOption[];
  multiple?: boolean;
  allowOther?: boolean;
  otherLabel?: string;
  answer?: QuestionAnswer | null;
  onAnswer: (answer: QuestionAnswer) => void;
  onSkip?: () => void;
  skipped?: boolean;
  skippedText?: string;
  autoFocus?: boolean;
  labels?: ClarifyingQuestionLabels;
}

const OTHER = '__other__';
const EASE = 'cubic-bezier(0.23,1,0.32,1)';
const MORPH = 'cubic-bezier(0.16,1,0.3,1)';

function Reveal({
  show,
  reduced,
  className = '',
  children,
}: {
  show: boolean;
  reduced: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span
      aria-hidden={!show || undefined}
      className={`grid ${className}`}
      style={{
        gridTemplateColumns: show ? '1fr' : '0fr',
        opacity: show ? 1 : 0,
        filter: show ? 'none' : 'blur(3px)',
        transition: reduced
          ? 'none'
          : `grid-template-columns 460ms ${MORPH}, opacity ${show ? '320ms' : '160ms'} ${MORPH}, filter 320ms ${MORPH}`,
      }}
    >
      <span className="min-w-0 truncate [clip-path:inset(-4px_-2px)]">{children}</span>
    </span>
  );
}

function DrawnCheck({
  drawn,
  reduced,
  className = 'size-[0.75rem]',
}: {
  drawn: boolean;
  reduced: boolean;
  className?: string;
}) {
  return (
    <svg viewBox="0 0 16 16" fill="none" className={className}>
      <path
        d="M3.5 8.5 6.5 11.5 12.5 4.5"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        pathLength={1}
        strokeDasharray={1}
        style={{
          strokeDashoffset: drawn ? 0 : 1,
          transition: drawn && !reduced ? `stroke-dashoffset 320ms ${MORPH} 60ms` : 'none',
        }}
      />
    </svg>
  );
}

export function ClarifyingQuestion({
  question,
  detail,
  options,
  multiple = false,
  allowOther = true,
  otherLabel,
  answer,
  onAnswer,
  onSkip,
  skipped = false,
  skippedText = 'the agent will decide',
  autoFocus = false,
  labels,
  className = '',
  ...props
}: ClarifyingQuestionProps) {
  const id = React.useId();
  const reduced = useInteractionReducedMotion();
  const [own, setOwn] = React.useState<QuestionAnswer | null>(null);
  const [ownSkipped, setOwnSkipped] = React.useState(false);
  const [picked, setPicked] = React.useState<string[]>([]);
  const [otherOpen, setOtherOpen] = React.useState(false);
  const [otherText, setOtherText] = React.useState('');
  const [active, setActive] = React.useState(0);
  const [highlight, setHighlight] = React.useState({ top: 0, height: 0, ready: false });

  const surfaceRef = React.useRef<HTMLDivElement>(null);
  const rowRefs = React.useRef<(HTMLButtonElement | HTMLDivElement | null)[]>([]);
  const otherRef = React.useRef<HTMLInputElement>(null);
  const didAutoFocus = React.useRef(false);

  const resolvedOtherLabel = otherLabel ?? labels?.otherLabel ?? 'Something else';
  const waitingLabel = labels?.waiting ?? 'Needs your answer';
  const skipLabel = labels?.skip ?? 'Skip';
  const continueLabel = labels?.continueLabel ?? 'Continue';
  const typeAnswerLabel = labels?.typeAnswer ?? 'Type your answer';
  const sendAnswerLabel = labels?.sendAnswer ?? 'Send answer';
  const skippedPrefix = labels?.skippedPrefix ?? 'Skipped';

  const final = answer ?? own;
  const isSkipped = skipped || ownSkipped;
  const done = Boolean(final) || isSkipped;
  const rows = allowOther ? [...options, { id: OTHER, label: resolvedOtherLabel }] : options;

  function fold() {
    if (surfaceRef.current?.contains(document.activeElement)) surfaceRef.current.focus({ preventScroll: true });
  }

  React.useEffect(() => {
    if (didAutoFocus.current || !autoFocus || done) return;
    didAutoFocus.current = true;
    rowRefs.current[0]?.focus({ preventScroll: true });
  }, [autoFocus, done]);

  React.useEffect(() => {
    if (otherOpen) otherRef.current?.focus({ preventScroll: true });
  }, [otherOpen]);

  const chooseRef = React.useRef<(i: number) => void>(() => {});
  React.useEffect(() => {
    if (done) return undefined;
    const onKey = (e: KeyboardEvent) => {
      const focused = document.activeElement;
      if ((focused && focused !== document.body) || e.metaKey || e.ctrlKey || e.altKey || !/^[1-9]$/.test(e.key))
        return;
      if (Number(e.key) > rows.length) return;
      e.preventDefault();
      chooseRef.current(Number(e.key) - 1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [done, rows.length]);

  React.useLayoutEffect(() => {
    const row = rowRefs.current[active];
    if (!row || done) return;
    const top = row.offsetTop;
    const height = row.offsetHeight;
    setHighlight((h) => (h.top === top && h.height === height && h.ready ? h : { top, height, ready: h.height > 0 }));
  }, [active, otherOpen, done, rows.length]);

  function submit(picks: string[], other?: string) {
    const order = (x: string) => options.findIndex((o) => o.id === x);
    const ids = [...picks].sort((a, b) => order(a) - order(b));
    const next: QuestionAnswer = {
      ids,
      labels: ids.map((i) => options.find((o) => o.id === i)?.label ?? i),
      ...(other ? { other } : {}),
    };
    fold();
    if (answer === undefined) setOwn(next);
    onAnswer(next);
  }

  function skip() {
    fold();
    setOwnSkipped(true);
    onSkip?.();
  }

  function choose(i: number) {
    const row = rows[i];
    if (!row) return;
    setActive(i);
    if (row.id === OTHER) {
      setOtherOpen((o) => (multiple ? !o : true));
      return;
    }
    if (multiple) setPicked((p) => (p.includes(row.id) ? p.filter((x) => x !== row.id) : [...p, row.id]));
    else submit([row.id]);
  }

  React.useLayoutEffect(() => {
    chooseRef.current = choose;
  });

  function submitOther() {
    const text = otherText.trim();
    if (!text) return;
    if (multiple) submit(picked, text);
    else submit([], text);
  }

  function onListKey(e: React.KeyboardEvent) {
    if (e.target instanceof HTMLInputElement) return;
    if (/^[1-9]$/.test(e.key) && Number(e.key) <= rows.length) {
      e.preventDefault();
      choose(Number(e.key) - 1);
      rowRefs.current[Number(e.key) - 1]?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      setActive(next);
      rowRefs.current[next]?.focus();
    }
  }

  const summary = final ? [...final.labels, final.other].filter(Boolean).join(', ') : '';
  const receipt = isSkipped && !final ? `${skippedPrefix}, ${skippedText}` : summary;
  const count = picked.length + (otherOpen && otherText.trim() ? 1 : 0);
  const canContinue = count > 0;

  return (
    <div
      ref={surfaceRef}
      tabIndex={-1}
      className={`overflow-hidden rounded-lg border border-border bg-card outline-none ${className}`}
      {...props}
    >
      <div
        className="flex min-w-0 items-center text-caption"
        style={{
          padding: done ? '0.75rem 1rem' : '0.875rem 1rem 0',
          transition: reduced ? 'none' : `padding 460ms ${MORPH}`,
        }}
      >
        <span aria-hidden="true" className="relative mr-xs flex size-icon-sm shrink-0 items-center justify-center">
          <span className="absolute inset-0 flex items-center justify-center" style={interactionIcon(!done, reduced)}>
            <span className="relative flex size-[0.375rem]">
              <span
                className={`absolute inset-0 rounded-full bg-accent motion-reduce:animate-none ${
                  done ? '' : 'animate-[ui-ping_1.6s_cubic-bezier(0,0,0.2,1)_infinite]'
                }`}
              />
              <span className="relative size-[0.375rem] rounded-full bg-accent" />
            </span>
          </span>
          <span
            className="absolute inset-0 flex items-center justify-center rounded-full bg-muted text-muted-foreground"
            style={interactionIcon(done, reduced)}
          >
            <DrawnCheck drawn={done} reduced={reduced} className="size-[0.625rem]" />
          </span>
        </span>
        <span aria-hidden={done || undefined} className="shrink-0 text-muted-foreground">
          <TextMorph>{done ? '' : waitingLabel}</TextMorph>
        </span>
        <Reveal show={done} reduced={reduced} className="min-w-0">
          <span title={question} className="text-muted-foreground">
            {question}
          </span>
        </Reveal>
        <Reveal show={done} reduced={reduced} className="max-w-[55%] shrink-0">
          <span aria-hidden="true" className="px-xs text-muted-foreground/50">
            ·
          </span>
          <span title={receipt} className="font-medium text-foreground">
            {receipt}
          </span>
        </Reveal>
      </div>
      <output className="sr-only">{done ? `${question}: ${receipt}` : ''}</output>

      <div
        inert={done}
        aria-hidden={done || undefined}
        className="grid"
        style={{
          gridTemplateRows: done ? '0fr' : '1fr',
          opacity: done ? 0 : 1,
          transition: reduced
            ? 'none'
            : `grid-template-rows 460ms ${MORPH}, opacity ${done ? '180ms' : '320ms'} ${MORPH}`,
        }}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="p-xs pt-0">
            <div className="px-sm pb-sm">
              <p id={`${id}-q`} className="mt-xs text-label leading-snug text-foreground">
                {question}
              </p>
              {detail && <p className="mt-2xs text-caption leading-relaxed text-muted-foreground">{detail}</p>}
            </div>

            <div role={multiple ? 'group' : 'radiogroup'} aria-labelledby={`${id}-q`} className="relative">
              <span
                aria-hidden="true"
                className="absolute inset-x-0 top-0 rounded-md bg-muted/70"
                style={{
                  height: highlight.height,
                  transform: `translateY(${highlight.top}px)`,
                  transition: highlight.ready && !reduced ? `transform 200ms ${EASE}, height 200ms ${EASE}` : 'none',
                }}
              />
              {rows.map((row, i) => {
                const isOther = row.id === OTHER;
                const checked = isOther ? otherOpen : picked.includes(row.id);
                const description = 'description' in row ? row.description : undefined;
                const marker = multiple ? (
                  <span
                    aria-hidden="true"
                    className={`flex size-[1.125rem] shrink-0 items-center justify-center rounded-[0.375rem] transition-[background-color,box-shadow] duration-200 ${
                      checked ? 'bg-primary text-primary-foreground' : 'shadow-[inset_0_0_0_1.5px_var(--border)]'
                    }`}
                  >
                    <DrawnCheck drawn={checked} reduced={reduced} />
                  </span>
                ) : (
                  <kbd
                    aria-hidden="true"
                    className={`flex size-[1.125rem] shrink-0 items-center justify-center rounded-[0.375rem] text-caption transition-colors ${
                      i === active
                        ? 'bg-background text-foreground shadow-[0_0_0_1px_var(--border)]'
                        : 'text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]'
                    }`}
                  >
                    {i + 1}
                  </kbd>
                );

                if (isOther && otherOpen) {
                  return (
                    <div
                      key={row.id}
                      ref={(el) => {
                        rowRefs.current[i] = el;
                      }}
                      className="relative flex min-h-touch items-center gap-sm rounded-md px-sm"
                    >
                      {marker}
                      <input
                        ref={otherRef}
                        value={otherText}
                        onChange={(e) => setOtherText(e.target.value)}
                        onFocus={() => setActive(i)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            submitOther();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setOtherOpen(false);
                            requestAnimationFrame(() => rowRefs.current[i]?.focus());
                          }
                        }}
                        placeholder={typeAnswerLabel}
                        aria-label={resolvedOtherLabel}
                        className="h-xl min-w-0 flex-1 animate-[ui-fade-in_200ms_ease-out_both] bg-transparent text-body text-foreground outline-none placeholder:text-muted-foreground motion-reduce:animate-none sm:text-label"
                      />
                      {!multiple && (
                        <button
                          type="button"
                          aria-label={sendAnswerLabel}
                          disabled={!otherText.trim()}
                          onClick={submitOther}
                          className={`flex size-[1.75rem] shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-[opacity,transform] active:scale-[0.94] disabled:cursor-default disabled:opacity-30 ${INTERACTION_FOCUS}`}
                        >
                          <ArrowUpIcon className="size-[0.875rem]" weight="bold" />
                        </button>
                      )}
                    </div>
                  );
                }

                return (
                  <button
                    key={row.id}
                    ref={(el) => {
                      rowRefs.current[i] = el;
                    }}
                    type="button"
                    role={multiple ? 'checkbox' : 'radio'}
                    aria-checked={multiple ? checked : false}
                    tabIndex={i === active ? 0 : -1}
                    onClick={() => choose(i)}
                    onKeyDown={onListKey}
                    onPointerMove={() => i !== active && setActive(i)}
                    onFocus={() => setActive(i)}
                    className="relative flex min-h-touch w-full cursor-pointer items-center gap-sm rounded-md px-sm py-xs text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-inset"
                  >
                    {marker}
                    <span className="min-w-0 flex-1">
                      <span className={`block text-label ${isOther ? 'text-muted-foreground' : 'text-foreground'}`}>
                        {isOther ? `${row.label}…` : row.label}
                      </span>
                      {description && (
                        <span className="mt-px block text-caption leading-snug text-muted-foreground">
                          {description}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            {(onSkip || multiple) && (
              <div className="flex items-center justify-between gap-xs px-2xs pt-xs pb-2xs">
                {onSkip ? (
                  <button
                    type="button"
                    onClick={skip}
                    className={`h-xl cursor-pointer rounded-full px-sm text-caption text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ${INTERACTION_FOCUS}`}
                  >
                    {skipLabel}
                  </button>
                ) : (
                  <span />
                )}
                {multiple && (
                  <button
                    type="button"
                    disabled={!canContinue}
                    onClick={() => submit(picked, otherOpen && otherText.trim() ? otherText.trim() : undefined)}
                    className={`inline-flex h-xl cursor-pointer items-center rounded-full bg-primary px-sm text-caption font-medium text-primary-foreground transition-[opacity,transform] duration-300 active:scale-[0.96] disabled:cursor-default disabled:opacity-35 ${INTERACTION_FOCUS}`}
                  >
                    {continueLabel}
                    <span
                      aria-hidden="true"
                      className="grid"
                      style={{
                        gridTemplateColumns: count > 0 ? '1fr' : '0fr',
                        opacity: count > 0 ? 1 : 0,
                        transition: reduced ? 'none' : `grid-template-columns 380ms ${MORPH}, opacity 260ms ${MORPH}`,
                      }}
                    >
                      <span className="flex min-w-0 items-baseline overflow-hidden whitespace-nowrap tabular-nums">
                        &nbsp;·&nbsp;
                        <NumberRoll value={Math.max(count, 1)} duration={500} />
                      </span>
                    </span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
