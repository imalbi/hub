// Hairline UI components, MIT License. Copyright (c) 2026 Hairline UI.
// https://hairlineui.com/license#components
'use client';

import * as React from 'react';
import {
  CaretDownIcon,
  GlobeIcon,
  MagnifyingGlassIcon,
  ProhibitIcon,
  SparkleIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react';
import { SHEEN } from './loading-skeleton.tsx';
import { NumberRoll } from './number-roll.tsx';
import { TextMorph } from './text-morph.tsx';
import { INTERACTION_FOCUS, interactionIcon, useInteractionReducedMotion } from './ui-interaction-motion.ts';

/* ─────────────────────────────────────────────────────────
 * THINKING TRACE: an expandable record of what an agent did
 *
 *   steps      a checklist: spinner on the live step, which blurs
 *              into a check that draws itself when it's done
 *   reasoning  sentences of reasoning
 *   search     the query, then the sources read
 *   tools      tool calls: action labels and optional inline results
 *
 * Drive it from your stream: pass the steps you have so far and a
 * status. It opens while running, folds away once done (stays open
 * on error so the failure is visible), and can always be reopened.
 * ───────────────────────────────────────────────────────── */

export type ThinkingVariant = 'steps' | 'reasoning' | 'search' | 'tools';
export type ThinkingStatus = 'running' | 'done' | 'error' | 'cancelled';
export type ThinkingStepStatus = 'pending' | 'running' | 'done' | 'error';

export interface ThinkingStep {
  /** A step, a sentence of reasoning, a source title or a tool name. */
  label: string;
  /** Supporting text: a count or a domain. */
  detail?: string;
  /** Makes the row a link, e.g. a search source. */
  href?: string;
  /** Replaces the row's default mark, e.g. a site favicon. */
  icon?: React.ReactNode;
  /** Defaults to "running" for the last step while running, "done" otherwise. */
  status?: ThinkingStepStatus;
  /** Lines added and removed, for edit tool calls. */
  additions?: number;
  deletions?: number;
  /** Controls whether `onStepClick` makes this row interactive (defaults to true). */
  interactive?: boolean;
  /** Accessible expansion state when `onStepClick` toggles `panel`. */
  expanded?: boolean;
  /** Inline content rendered below this row when expanded. */
  panel?: React.ReactNode;
}

export interface ThinkingTraceLabels {
  running?: Partial<Record<ThinkingVariant, string>>;
  done?: string;
  error?: string;
  cancelled?: string;
  stepFailed?: string;
  more?: (count: number) => string;
}

export interface ThinkingTraceProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  steps: ThinkingStep[];
  variant?: ThinkingVariant;
  status?: ThinkingStatus;
  /** Header while running. Defaults per variant. */
  label?: string;
  /** Header once settled. Also used as the accessible label when `doneContent` is provided. */
  doneLabel?: string;
  /** Optional rich header node when settled (e.g. mixed neutral and danger segments). */
  doneContent?: React.ReactNode;
  /** When the work started (ms). Shows a live timer and times the done label. */
  startedAt?: number;
  /** How long it took (ms), if your stream reports it. */
  duration?: number;
  /** The search query, shown above the sources. */
  query?: string;
  /** Items not listed, shown as "+N more". */
  more?: number;
  /** Replaces the sparkle in the header. */
  icon?: React.ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Makes rows without an href clickable, e.g. to show a tool's output. */
  onStepClick?: (step: ThinkingStep, index: number) => void;
  labels?: ThinkingTraceLabels;
}

const DEFAULT_RUNNING_LABEL: Record<ThinkingVariant, string> = {
  steps: 'Thinking',
  reasoning: 'Thinking',
  search: 'Searching the web',
  tools: 'Running tools',
};

const HEADER_ICON_KEYS = ['sparkle', 'error', 'cancelled'] as const;
const SOURCE_TONES = ['bg-muted', 'bg-surface-raised', 'bg-accent/20', 'bg-primary/15'];
const ROW = 'flex min-h-[1.75rem] w-full gap-xs rounded-sm px-[0.375rem] py-[0.125rem] text-left';
const MORPH = 'cubic-bezier(0.16,1,0.3,1)';
const TWO_DIGITS = { minimumIntegerDigits: 2 };

/** A piece of a line that opens out of nothing and folds back into it. */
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
          : `grid-template-columns 420ms ${MORPH}, opacity ${show ? '300ms' : '160ms'} ${MORPH}, filter 300ms ${MORPH}`,
      }}
    >
      <span className="min-w-0 whitespace-nowrap [clip-path:inset(-4px_0)]">{children}</span>
    </span>
  );
}

/** Seconds that roll up as they pass; minutes slide open at the first minute. */
function Elapsed({ ms, reduced }: { ms: number; reduced: boolean }) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  return (
    <span className="inline-flex items-baseline">
      <Reveal show={minutes > 0} reduced={reduced}>
        <NumberRoll value={minutes} suffix="m" duration={500} />
        &nbsp;
      </Reveal>
      <NumberRoll
        value={minutes ? total % 60 : total}
        format={minutes ? TWO_DIGITS : undefined}
        suffix="s"
        direction="up"
        duration={500}
      />
    </span>
  );
}

function StepCheck({ drawn, reduced }: { drawn: boolean; reduced: boolean }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" className="size-[0.875rem]">
      <path
        d="M3.5 8.5 6.5 11.5 12.5 4.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        pathLength={1}
        strokeDasharray={1}
        style={{
          strokeDashoffset: drawn ? 0 : 1,
          transition: drawn && !reduced ? `stroke-dashoffset 380ms ${MORPH} 100ms` : 'none',
        }}
      />
    </svg>
  );
}

function toneFor(key: string) {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return SOURCE_TONES[Math.abs(hash) % SOURCE_TONES.length];
}

function formatDuration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Spins only while it's showing, so a faded-out spinner never keeps the page busy. */
function Spinner({ spinning = true }: { spinning?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`size-[0.75rem] shrink-0 rounded-full border-[1.5px] border-border border-t-foreground/70 motion-reduce:animate-none ${
        spinning ? 'animate-spin' : ''
      }`}
    />
  );
}

export function ThinkingTrace({
  steps,
  variant = 'steps',
  status = 'done',
  label,
  doneLabel,
  doneContent,
  startedAt,
  duration,
  query,
  more,
  icon,
  open,
  defaultOpen,
  onOpenChange,
  onStepClick,
  labels,
  className = '',
  ...props
}: ThinkingTraceProps) {
  const reduced = useInteractionReducedMotion();
  const running = status === 'running';
  const [autoOpen, setAutoOpen] = React.useState(running || status === 'error');
  const [userOpen, setUserOpen] = React.useState<boolean | undefined>(defaultOpen);
  const expanded = open ?? userOpen ?? autoOpen;
  const panelId = React.useId();
  const [initialCount] = React.useState(steps.length);

  const [now, setNow] = React.useState(startedAt ?? 0);
  const [endedAt, setEndedAt] = React.useState<number | undefined>(undefined);
  if (running && endedAt !== undefined) setEndedAt(undefined);
  React.useEffect(() => {
    if (!running) {
      if (endedAt !== undefined) return undefined;
      const frame = requestAnimationFrame(() => setEndedAt(Date.now()));
      return () => cancelAnimationFrame(frame);
    }
    if (startedAt === undefined) return undefined;
    const first = window.setTimeout(() => setNow(Date.now()), 0);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [running, startedAt, endedAt]);

  if ((running || status === 'error') && !autoOpen) setAutoOpen(true);
  React.useEffect(() => {
    if (running || status === 'error') return undefined;
    const timer = window.setTimeout(() => setAutoOpen(false), 900);
    return () => window.clearTimeout(timer);
  }, [running, status]);

  const toggle = () => {
    const next = !expanded;
    if (open === undefined) setUserOpen(next);
    onOpenChange?.(next);
  };

  const took = duration ?? (startedAt !== undefined && endedAt !== undefined ? endedAt - startedAt : undefined);
  const timed =
    status === 'done' && !doneLabel && (variant === 'steps' || variant === 'reasoning') && took !== undefined;
  const settledLabel =
    status === 'error'
      ? (labels?.error ?? 'Couldn’t finish')
      : status === 'cancelled'
        ? (labels?.cancelled ?? 'Stopped')
        : variant === 'search'
          ? (labels?.done ?? 'Searched the web')
          : variant === 'tools'
            ? (labels?.done ?? `Ran ${steps.length} ${steps.length === 1 ? 'tool' : 'tools'}`)
            : timed
              ? (labels?.done ?? 'Thought for')
              : (labels?.done ?? 'Thought it through');
  const runningLabel = label ?? labels?.running?.[variant] ?? DEFAULT_RUNNING_LABEL[variant];
  const text = running ? runningLabel : (doneLabel ?? settledLabel);
  const showTime = (running && startedAt !== undefined) || timed;
  const time = running ? now - (startedAt ?? now) : (took ?? 0);
  const spoken = running ? text : timed ? `${text} ${formatDuration(time)}` : text;

  const headerIcons: Record<'sparkle' | 'error' | 'cancelled', React.ReactNode> = {
    sparkle: <SparkleIcon className="size-icon-sm" weight="fill" />,
    error: <WarningCircleIcon className="size-icon-sm text-danger" />,
    cancelled: <ProhibitIcon className="size-icon-sm" />,
  };
  const headerKey = status === 'error' ? 'error' : status === 'cancelled' ? 'cancelled' : 'sparkle';

  return (
    <div className={`flex w-full flex-col ${className}`} {...props}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        aria-label={text}
        onClick={toggle}
        className={`flex min-h-[2rem] w-full cursor-pointer items-center gap-xs rounded-md px-[0.375rem] py-2xs text-left text-caption font-normal transition-colors duration-100 hover:bg-muted/60 ${INTERACTION_FOCUS}`}
      >
        <span
          aria-hidden="true"
          className={`relative flex size-icon-sm shrink-0 transition-colors duration-200 ${
            running ? 'text-foreground/70' : 'text-muted-foreground'
          }`}
        >
          {icon ??
            HEADER_ICON_KEYS.map((k) => (
              <span
                key={k}
                className="absolute inset-0 flex items-center justify-center"
                style={interactionIcon(k === headerKey, reduced)}
              >
                {headerIcons[k]}
              </span>
            ))}
        </span>
        <span className="flex min-w-0 flex-1 items-baseline">
          <span
            className={`min-w-0 truncate transition-colors duration-300 ${running ? SHEEN : 'text-muted-foreground'}`}
          >
            {!running && doneContent ? doneContent : <TextMorph>{text}</TextMorph>}
          </span>
          {(startedAt !== undefined || duration !== undefined) && (
            <Reveal show={showTime} reduced={reduced} className="shrink-0">
              <span className="pl-[0.375rem] text-caption font-normal text-muted-foreground tabular-nums">
                <Elapsed ms={time} reduced={reduced} />
              </span>
            </Reveal>
          )}
        </span>
        <CaretDownIcon
          aria-hidden="true"
          className={`ml-auto size-[0.875rem] shrink-0 text-muted-foreground transition-transform duration-300 motion-reduce:transition-none ${
            expanded ? 'rotate-180' : ''
          }`}
        />
      </button>
      {/* Outside the button, so its name stays its label. Never the ticking timer. */}
      <output className="sr-only">{spoken}</output>

      <div
        id={panelId}
        inert={!expanded}
        className="grid overflow-hidden"
        style={{
          gridTemplateRows: expanded ? '1fr' : '0fr',
          opacity: expanded ? 1 : 0,
          visibility: expanded ? 'visible' : 'hidden',
          transition: reduced
            ? 'none'
            : `grid-template-rows 420ms ${MORPH}, opacity 320ms ${MORPH}, visibility 0ms linear ${expanded ? '0ms' : '420ms'}`,
        }}
      >
        <div className="min-h-0">
          <div className="mt-2xs ml-xs border-l border-dashed border-border pl-md">
            <ul className="flex flex-col gap-[0.125rem] py-2xs">
              {query && (
                <li className="flex h-[1.75rem] animate-[ui-fade-up_300ms_cubic-bezier(0.23,1,0.32,1)_both] items-center gap-xs px-[0.375rem] text-caption text-muted-foreground motion-reduce:animate-none">
                  <MagnifyingGlassIcon className="size-[0.875rem] shrink-0" aria-hidden="true" />
                  <span className="truncate">{query}</span>
                </li>
              )}

              {steps.map((step, i) => {
                const last = i === steps.length - 1;
                const stepStatus: ThinkingStepStatus =
                  step.status ?? (last && running ? 'running' : last && status === 'error' ? 'error' : 'done');
                const failed = stepStatus === 'error';
                const pending = stepStatus === 'pending';
                const align = variant === 'reasoning' ? 'items-start' : 'items-center';

                const mark =
                  variant === 'steps' ? (
                    <span
                      aria-hidden="true"
                      className={`relative flex size-[0.875rem] shrink-0 items-center justify-center ${
                        align === 'items-start' ? 'mt-px' : ''
                      }`}
                    >
                      <span
                        className="absolute inset-0 flex items-center justify-center"
                        style={interactionIcon(pending, reduced)}
                      >
                        <span className="size-[0.75rem] rounded-full border-[1.5px] border-border" />
                      </span>
                      <span
                        className="absolute inset-0 flex items-center justify-center"
                        style={interactionIcon(stepStatus === 'running', reduced)}
                      >
                        <Spinner spinning={stepStatus === 'running'} />
                      </span>
                      <span
                        className="absolute inset-0 flex items-center justify-center text-muted-foreground"
                        style={interactionIcon(stepStatus === 'done', reduced)}
                      >
                        <StepCheck drawn={stepStatus === 'done'} reduced={reduced} />
                      </span>
                      <span
                        className="absolute inset-0 flex items-center justify-center text-danger"
                        style={interactionIcon(failed, reduced)}
                      >
                        <XIcon className="size-[0.875rem]" weight="bold" />
                      </span>
                    </span>
                  ) : variant === 'tools' ? (
                    step.icon ? (
                      <span aria-hidden="true" className="flex size-[0.875rem] shrink-0 items-center justify-center">
                        {step.icon}
                      </span>
                    ) : (
                      <span
                        aria-hidden="true"
                        className="relative flex size-[0.875rem] shrink-0 items-center justify-center"
                      >
                        <span
                          className="absolute inset-0 flex items-center justify-center"
                          style={interactionIcon(pending, reduced)}
                        >
                          <span className="size-[0.625rem] rounded-full border-[1.5px] border-border" />
                        </span>
                        <span
                          className="absolute inset-0 flex items-center justify-center"
                          style={interactionIcon(stepStatus === 'running', reduced)}
                        >
                          <Spinner spinning={stepStatus === 'running'} />
                        </span>
                        <span
                          className="absolute inset-0 flex items-center justify-center text-muted-foreground"
                          style={interactionIcon(stepStatus === 'done', reduced)}
                        >
                          <StepCheck drawn={stepStatus === 'done'} reduced={reduced} />
                        </span>
                        <span
                          className="absolute inset-0 flex items-center justify-center text-danger"
                          style={interactionIcon(failed, reduced)}
                        >
                          <WarningCircleIcon className="size-[0.875rem]" />
                        </span>
                      </span>
                    )
                  ) : variant === 'search' ? (
                    step.icon ? (
                      <span
                        aria-hidden="true"
                        className="flex size-[0.875rem] shrink-0 items-center justify-center overflow-hidden rounded-full"
                      >
                        {step.icon}
                      </span>
                    ) : (
                      <span
                        aria-hidden="true"
                        className={`flex size-[0.875rem] shrink-0 items-center justify-center rounded-full text-foreground ${
                          failed ? 'bg-muted-foreground/40' : toneFor(step.detail ?? step.label)
                        }`}
                      >
                        <GlobeIcon className="size-[0.5625rem]" weight="bold" />
                      </span>
                    )
                  ) : null;

                const trailing =
                  variant === 'search' || (variant === 'tools' && labels?.stepFailed) ? (
                    <span className="ml-auto flex shrink-0 items-center pl-xs">
                      {variant === 'search' ? (
                        <span
                          className="flex justify-end overflow-hidden"
                          style={{
                            width: stepStatus === 'running' ? 12 : 0,
                            ...interactionIcon(stepStatus === 'running', reduced),
                            transition: reduced
                              ? 'none'
                              : `width 380ms ${MORPH}, opacity 260ms ${MORPH}, transform 380ms ${MORPH}, filter 260ms ${MORPH}`,
                          }}
                        >
                          <Spinner spinning={stepStatus === 'running'} />
                        </span>
                      ) : null}
                      {labels?.stepFailed ? (
                        <Reveal show={failed} reduced={reduced}>
                          <span className="text-caption font-medium text-danger">{labels.stepFailed}</span>
                        </Reveal>
                      ) : null}
                    </span>
                  ) : null;

                const content = (
                  <>
                    {mark}
                    {variant === 'tools' ? (
                      <>
                        <span
                          className={`min-w-0 text-caption font-normal ${
                            pending ? 'text-muted-foreground' : 'text-foreground'
                          }`}
                        >
                          {step.label}
                        </span>
                        {step.detail && (
                          <span className="min-w-0 truncate text-caption text-muted-foreground">{step.detail}</span>
                        )}
                      </>
                    ) : (
                      <>
                        <span
                          className={
                            variant === 'reasoning'
                              ? 'text-caption leading-relaxed text-muted-foreground'
                              : `min-w-0 truncate text-caption font-medium ${
                                  pending ? 'text-muted-foreground' : 'text-foreground'
                                }`
                          }
                        >
                          {step.label}
                        </span>
                        {step.detail && (
                          <span className="shrink-0 text-caption text-muted-foreground">{step.detail}</span>
                        )}
                      </>
                    )}
                    {step.additions !== undefined && (
                      <span className="shrink-0 text-caption tabular-nums">
                        <span className="text-success">+{step.additions}</span>{' '}
                        <span className="text-danger">−{step.deletions ?? 0}</span>
                      </span>
                    )}
                    {trailing}
                  </>
                );
                const delay = i < initialCount ? i * 90 : 0;
                const clickable = Boolean(onStepClick) && step.interactive !== false;

                return (
                  <li
                    key={`${i}-${step.label}`}
                    className="animate-[ui-fade-up_320ms_cubic-bezier(0.23,1,0.32,1)_both] motion-reduce:animate-none"
                    style={{ animationDelay: `${delay}ms` }}
                  >
                    {step.href ? (
                      <a
                        href={step.href}
                        target="_blank"
                        rel="noreferrer"
                        className={`${ROW} ${align} transition-colors duration-150 hover:bg-muted/60 ${INTERACTION_FOCUS}`}
                      >
                        {content}
                      </a>
                    ) : clickable ? (
                      <button
                        type="button"
                        aria-expanded={step.expanded}
                        onClick={() => onStepClick?.(step, i)}
                        className={`${ROW} ${align} cursor-pointer transition-colors duration-150 hover:bg-muted/60 ${INTERACTION_FOCUS}`}
                      >
                        {content}
                      </button>
                    ) : (
                      <div className={`${ROW} ${align}`}>{content}</div>
                    )}
                    {step.panel}
                  </li>
                );
              })}

              {more ? (
                <li className="animate-[ui-fade-in_300ms_ease-out_both] px-[0.375rem] pt-3xs text-caption text-muted-foreground motion-reduce:animate-none">
                  {labels?.more ? labels.more(more) : `+${more} more`}
                </li>
              ) : null}
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
