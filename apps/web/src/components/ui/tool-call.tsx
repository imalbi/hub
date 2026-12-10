// Hairline UI components, MIT License. Copyright (c) 2026 Hairline UI.
// https://hairlineui.com/license#components
'use client';

import * as React from 'react';
import {
  ArrowCounterClockwiseIcon,
  CaretDownIcon,
  ProhibitIcon,
  WarningCircleIcon,
  WrenchIcon,
} from '@phosphor-icons/react';
import { NumberRoll } from './number-roll.tsx';
import { TextMorph } from './text-morph.tsx';
import { INTERACTION_FOCUS, interactionIcon, useInteractionReducedMotion } from './ui-interaction-motion.ts';

export type ToolCallStatus = 'preparing' | 'running' | 'done' | 'error' | 'denied';

export interface ToolCallLabels {
  preparing?: string;
  running?: string;
  done?: string;
  error?: string;
  denied?: string;
  input?: string;
  output?: string;
  noArgs?: string;
  failed?: string;
  retry?: string;
  deniedNotice?: string;
}

export interface ToolCallProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  name: string;
  title?: string;
  status: ToolCallStatus;
  input?: unknown;
  output?: unknown;
  renderOutput?: (output: unknown) => React.ReactNode;
  errorText?: string;
  onRetry?: () => void;
  duration?: number;
  icon?: React.ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  labels?: ToolCallLabels;
}

const MORPH = 'cubic-bezier(0.16,1,0.3,1)';
const SHEEN =
  'text-foreground [mask-image:linear-gradient(90deg,rgb(0_0_0/0.45)_35%,#000_50%,rgb(0_0_0/0.45)_65%)] [mask-size:200%_100%] animate-[ui-sheen_1.4s_linear_infinite] motion-reduce:animate-none motion-reduce:[mask-image:none] motion-reduce:text-foreground/70';

const DEFAULT_STATUS_LABELS: Record<ToolCallStatus, string> = {
  preparing: 'Preparing',
  running: 'Running',
  done: 'Done',
  error: 'Failed',
  denied: 'Denied',
};

const ONE_DECIMAL = { minimumFractionDigits: 1, maximumFractionDigits: 1 };

function DrawnCheck({ drawn, reduced }: { drawn: boolean; reduced: boolean }) {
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
          transition: drawn && !reduced ? `stroke-dashoffset 420ms ${MORPH} 120ms` : 'none',
        }}
      />
    </svg>
  );
}

function Duration({ ms, rollIn }: { ms: number; rollIn: boolean }) {
  const from = rollIn ? 0 : undefined;
  if (ms < 1000) return <NumberRoll value={Math.round(ms)} suffix="ms" from={from} />;
  if (ms < 60000) return <NumberRoll value={Math.round(ms / 100) / 10} format={ONE_DECIMAL} suffix="s" from={from} />;
  return (
    <>
      <NumberRoll value={Math.floor(ms / 60000)} suffix="m" from={from} />
      &nbsp;
      <NumberRoll value={Math.round((ms % 60000) / 1000)} suffix="s" from={from} />
    </>
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function Value({ value }: { value: unknown }) {
  if (typeof value === 'string') return <span className="break-words text-foreground">{value}</span>;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null)
    return <span className="text-caption text-foreground">{String(value)}</span>;
  return <span className="text-caption break-all text-muted-foreground">{JSON.stringify(value)}</span>;
}

function Fields({ value, emptyText }: { value: unknown; emptyText: string }) {
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return <p className="text-caption text-muted-foreground">{emptyText}</p>;
    return (
      <dl className="grid grid-cols-[minmax(0,auto)_1fr] gap-x-md gap-y-xs text-caption">
        {entries.map(([key, v]) => (
          <React.Fragment key={key}>
            <dt className="leading-5 truncate text-muted-foreground">{key}</dt>
            <dd className="leading-5 min-w-0">
              <Value value={v} />
            </dd>
          </React.Fragment>
        ))}
      </dl>
    );
  }
  if (typeof value === 'string') return <p className="text-caption whitespace-pre-wrap text-foreground">{value}</p>;
  return (
    <pre className="max-h-56 leading-5 overflow-auto rounded-sm bg-muted px-sm py-xs text-caption text-foreground">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <p className="mb-xs text-caption font-medium tracking-[0.06em] text-muted-foreground uppercase">{children}</p>;
}

export function ToolCall({
  name,
  title,
  status,
  input,
  output,
  renderOutput,
  errorText,
  onRetry,
  duration,
  icon,
  open,
  defaultOpen = false,
  onOpenChange,
  labels,
  className = '',
  ...props
}: ToolCallProps) {
  const reduced = useInteractionReducedMotion();
  const [ownOpen, setOwnOpen] = React.useState<boolean | undefined>(defaultOpen ? true : undefined);
  const panelId = React.useId();
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const [bodyHeight, setBodyHeight] = React.useState<number | null>(null);
  const [prevStatus, setPrevStatus] = React.useState(status);
  const [finishes, setFinishes] = React.useState(0);
  if (prevStatus !== status) {
    setPrevStatus(status);
    if (status === 'done') setFinishes((n) => n + 1);
  }

  React.useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return undefined;
    const measure = () => setBodyHeight((h) => (h === el.offsetHeight ? h : el.offsetHeight));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const expanded = open ?? ownOpen ?? status === 'error';
  function toggle() {
    const next = !expanded;
    if (open === undefined) setOwnOpen(next);
    onOpenChange?.(next);
  }

  const statusLabels: Record<ToolCallStatus, string> = {
    preparing: labels?.preparing ?? DEFAULT_STATUS_LABELS.preparing,
    running: labels?.running ?? DEFAULT_STATUS_LABELS.running,
    done: labels?.done ?? DEFAULT_STATUS_LABELS.done,
    error: labels?.error ?? DEFAULT_STATUS_LABELS.error,
    denied: labels?.denied ?? DEFAULT_STATUS_LABELS.denied,
  };

  const showTime = status === 'done' && duration !== undefined;
  const icons: Partial<Record<ToolCallStatus, React.ReactNode>> = {
    running: (
      <span
        className={`size-[0.75rem] rounded-full border-[1.5px] border-border border-t-foreground/70 motion-reduce:animate-none ${
          status === 'running' ? 'animate-spin' : ''
        }`}
      />
    ),
    done: (
      <span className="text-success">
        <DrawnCheck drawn={status === 'done'} reduced={reduced} />
      </span>
    ),
    error: <WarningCircleIcon className="size-[0.875rem]" />,
    denied: <ProhibitIcon className="size-[0.875rem]" />,
  };

  const badge = (
    <span
      className={`flex items-center text-caption transition-colors duration-300 ${
        status === 'error'
          ? 'font-medium text-danger'
          : status === 'preparing'
            ? 'font-medium'
            : 'text-muted-foreground'
      }`}
    >
      <span
        aria-hidden="true"
        className="relative flex h-[0.875rem] shrink-0 items-center justify-center"
        style={{
          width: status === 'preparing' ? 0 : 14,
          marginRight: status === 'preparing' ? 0 : 5,
          transition: reduced ? 'none' : `width 380ms ${MORPH}, margin 380ms ${MORPH}`,
        }}
      >
        {(Object.keys(icons) as ToolCallStatus[]).map((s) => (
          <span
            key={s}
            className="absolute inset-0 flex items-center justify-center"
            style={interactionIcon(s === status, reduced)}
          >
            {icons[s]}
          </span>
        ))}
      </span>
      <span className={status === 'preparing' ? SHEEN : ''}>
        <TextMorph>{showTime ? '' : statusLabels[status]}</TextMorph>
      </span>
      {duration !== undefined && (
        <span
          aria-hidden={!showTime || undefined}
          className="grid"
          style={{
            gridTemplateColumns: showTime ? '1fr' : '0fr',
            opacity: showTime ? 1 : 0,
            transition: reduced ? 'none' : `grid-template-columns 420ms ${MORPH}, opacity 300ms ${MORPH}`,
          }}
        >
          <span className="flex min-w-0 whitespace-nowrap tabular-nums [clip-path:inset(-4px_0)]">
            <Duration key={finishes} ms={duration} rollIn={finishes > 0 && !reduced} />
          </span>
        </span>
      )}
    </span>
  );

  const hasBody =
    input !== undefined || (status === 'done' && output !== undefined) || status === 'error' || status === 'denied';

  return (
    <div className={`overflow-hidden rounded-md border border-border bg-card ${className}`} {...props}>
      <button
        type="button"
        aria-expanded={hasBody ? expanded : undefined}
        aria-controls={hasBody ? panelId : undefined}
        disabled={!hasBody}
        onClick={hasBody ? toggle : undefined}
        className={`flex w-full items-center gap-sm px-sm py-xs text-left transition-colors ${
          hasBody ? 'cursor-pointer hover:bg-muted/60' : 'cursor-default'
        } ${INTERACTION_FOCUS}`}
      >
        <span
          aria-hidden="true"
          className="flex size-[1.75rem] shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground"
        >
          {icon ?? <WrenchIcon className="size-[0.875rem]" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-label text-foreground">{title ?? name}</span>
          {title && name !== title && <span className="block truncate text-caption text-muted-foreground">{name}</span>}
        </span>
        <output className="shrink-0">{badge}</output>
        {hasBody && (
          <CaretDownIcon
            aria-hidden="true"
            className={`size-[0.875rem] shrink-0 text-muted-foreground transition-transform duration-300 motion-reduce:transition-none ${
              expanded ? 'rotate-180' : ''
            }`}
          />
        )}
      </button>

      {hasBody && (
        <div
          id={panelId}
          inert={!expanded}
          className="overflow-hidden"
          style={{
            height: expanded ? (bodyHeight ?? 'auto') : 0,
            opacity: expanded ? 1 : 0,
            transition: reduced || bodyHeight === null ? 'none' : `height 420ms ${MORPH}, opacity 300ms ${MORPH}`,
          }}
        >
          <div ref={bodyRef}>
            <div className="flex flex-col gap-md border-t border-border px-sm py-sm">
              {input !== undefined && (
                <section>
                  <SectionLabel>{labels?.input ?? 'Input'}</SectionLabel>
                  <Fields value={input} emptyText={labels?.noArgs ?? 'No arguments'} />
                </section>
              )}

              {status === 'done' && output !== undefined && (
                <section className="animate-[ui-fade-up_300ms_cubic-bezier(0.23,1,0.32,1)_both] motion-reduce:animate-none">
                  <SectionLabel>{labels?.output ?? 'Output'}</SectionLabel>
                  {renderOutput ? renderOutput(output) : <Fields value={output} emptyText="" />}
                </section>
              )}

              {status === 'error' && (
                <section className="flex animate-[ui-fade-up_300ms_cubic-bezier(0.23,1,0.32,1)_both] items-start justify-between gap-sm motion-reduce:animate-none">
                  <p className="leading-5 text-caption text-danger">{errorText ?? labels?.failed ?? 'Failed.'}</p>
                  {onRetry && (
                    <button
                      type="button"
                      onClick={onRetry}
                      className={`flex shrink-0 cursor-pointer items-center gap-xs rounded-sm border border-border px-xs py-2xs text-caption font-medium text-foreground transition-colors hover:bg-muted ${INTERACTION_FOCUS}`}
                    >
                      <ArrowCounterClockwiseIcon aria-hidden="true" className="size-[0.75rem]" />
                      {labels?.retry ?? 'Retry'}
                    </button>
                  )}
                </section>
              )}

              {status === 'denied' && (
                <p className="text-caption text-muted-foreground">{labels?.deniedNotice ?? 'Action declined.'}</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
