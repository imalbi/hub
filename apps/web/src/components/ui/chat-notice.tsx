// Hairline UI components, MIT License. Copyright (c) 2026 Hairline UI.
// https://hairlineui.com/license#components
'use client';

import * as React from 'react';
import {
  ArrowCounterClockwiseIcon,
  CaretDownIcon,
  HourglassIcon,
  StackIcon,
  WarningCircleIcon,
  WifiSlashIcon,
} from '@phosphor-icons/react';
import { NumberRoll } from './number-roll.tsx';
import { StatusButton } from './status-button.tsx';
import { TextMorph } from './text-morph.tsx';
import { INTERACTION_FOCUS, interactionIcon, useInteractionReducedMotion } from './ui-interaction-motion.ts';

export type ChatNoticeKind = 'error' | 'offline' | 'rate-limit' | 'context';

export interface ChatNoticeLabels {
  reconnecting?: string;
  showDetails?: string;
  hideDetails?: string;
  retryIdle?: string;
  retryPending?: string;
  offlineIdle?: string;
  offlinePending?: string;
  newChat?: string;
  summarize?: string;
  atPrefix?: string;
}

export interface ChatNoticeProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  kind: ChatNoticeKind;
  title?: string;
  description?: string;
  resetAt?: number;
  onReset?: () => void;
  onRetry?: () => void;
  retrying?: boolean;
  onUpgrade?: () => void;
  upgradeLabel?: string;
  onSummarize?: () => void;
  onNewChat?: () => void;
  details?: string;
  labels?: ChatNoticeLabels;
}

const MORPH = 'cubic-bezier(0.16,1,0.3,1)';
const BUTTON = `inline-flex min-h-[1.75rem] items-center gap-xs rounded-full px-sm text-caption font-medium transition-[background-color,color,transform] duration-300 active:scale-[0.97] ${INTERACTION_FOCUS}`;
const SECONDARY = `cursor-pointer ${BUTTON} text-foreground shadow-[inset_0_0_0_1px_var(--border)] hover:bg-muted`;
const PRIMARY = `cursor-pointer ${BUTTON} bg-primary text-primary-foreground hover:bg-primary/90`;
const TWO_DIGITS = { minimumIntegerDigits: 2 };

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
      className={`inline-grid align-bottom ${className}`}
      style={{
        gridTemplateColumns: show ? '1fr' : '0fr',
        opacity: show ? 1 : 0,
        filter: show ? 'none' : 'blur(3px)',
        transition: reduced
          ? 'none'
          : `grid-template-columns 460ms ${MORPH}, opacity ${show ? '320ms' : '160ms'} ${MORPH}, filter 320ms ${MORPH}`,
      }}
    >
      <span className="min-w-0 whitespace-nowrap [clip-path:inset(-4px_-2px)]">{children}</span>
    </span>
  );
}

function useCountdown(resetAt: number | undefined, onReset?: () => void) {
  const [now, setNow] = React.useState<number | null>(null);
  const fired = React.useRef(false);
  React.useEffect(() => {
    if (resetAt === undefined) return undefined;
    fired.current = false;
    const tick = () => {
      const t = Date.now();
      setNow(t);
      if (t >= resetAt && !fired.current) {
        fired.current = true;
        onReset?.();
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [resetAt, onReset]);
  return resetAt === undefined || now === null ? undefined : Math.max(0, resetAt - now);
}

function Countdown({ ms, reduced }: { ms: number; reduced: boolean }) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(s / 3600);
  const minutes = hours ? Math.floor((s % 3600) / 60) : Math.floor(s / 60);
  return (
    <span className="inline-flex items-baseline tabular-nums">
      <Reveal show={hours > 0} reduced={reduced}>
        <NumberRoll value={hours} suffix="h" duration={600} />
        &nbsp;
      </Reveal>
      <NumberRoll
        value={minutes}
        suffix={hours ? 'm' : ''}
        format={hours ? TWO_DIGITS : undefined}
        direction="down"
        duration={600}
      />
      <Reveal show={!hours} reduced={reduced}>
        :<NumberRoll value={s % 60} format={TWO_DIGITS} direction="down" duration={600} />
      </Reveal>
    </span>
  );
}

export function ChatNotice({
  kind,
  title,
  description,
  resetAt,
  onReset,
  onRetry,
  retrying = false,
  onUpgrade,
  upgradeLabel = 'Upgrade',
  onSummarize,
  onNewChat,
  details,
  labels,
  className = '',
  ...props
}: ChatNoticeProps) {
  const reduced = useInteractionReducedMotion();
  const left = useCountdown(kind === 'rate-limit' ? resetAt : undefined, onReset);
  const ready = left === 0;
  const [detailsOpen, setDetailsOpen] = React.useState(false);
  const detailsId = React.useId();
  const counting = kind === 'rate-limit' && description === undefined && resetAt !== undefined && !ready;

  const preset = {
    error: {
      title: 'Something went wrong',
      description: 'The answer did not finish.',
    },
    offline: {
      title: 'Offline',
      description: 'Waiting for connection.',
    },
    'rate-limit': {
      title: ready ? 'Ready again' : 'Rate limit reached',
      description: ready ? 'Reset complete.' : resetAt !== undefined ? 'Resets in' : 'Resets soon.',
    },
    context: {
      title: 'Conversation is getting long',
      description: 'Earlier messages may be omitted.',
    },
  }[kind];

  const iconKey = kind === 'rate-limit' && ready ? 'ready' : kind;
  const icons: Record<string, React.ReactNode> = {
    error: <WarningCircleIcon className="size-icon-sm text-danger" />,
    offline: <WifiSlashIcon className="size-icon-sm text-muted-foreground" />,
    'rate-limit': <HourglassIcon className="size-icon-sm text-accent" />,
    ready: (
      <svg viewBox="0 0 16 16" fill="none" className="size-icon-sm text-success">
        <path
          d="M3.5 8.5 6.5 11.5 12.5 4.5"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          pathLength={1}
          strokeDasharray={1}
          style={{
            strokeDashoffset: iconKey === 'ready' ? 0 : 1,
            transition: iconKey === 'ready' && !reduced ? `stroke-dashoffset 420ms ${MORPH} 140ms` : 'none',
          }}
        />
      </svg>
    ),
    context: <StackIcon className="size-icon-sm text-muted-foreground" />,
  };
  const shownIcons = kind === 'rate-limit' ? ['rate-limit', 'ready'] : [kind];
  const resetsAt =
    resetAt !== undefined && left !== undefined
      ? new Date(resetAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : undefined;

  return (
    <div className="w-full">
      <div className="@container w-full">
        <div
          role={kind === 'error' ? 'alert' : 'status'}
          className={`flex animate-[ui-fade-up_320ms_cubic-bezier(0.23,1,0.32,1)_both] flex-col gap-sm rounded-md border border-border bg-card px-sm py-sm motion-reduce:animate-none @[36rem]:flex-row @[36rem]:items-start ${className}`}
          {...props}
        >
          <div className="flex min-w-0 flex-1 gap-sm">
            <span aria-hidden="true" className="relative mt-[0.125rem] flex size-icon-sm shrink-0">
              {shownIcons.map((k) => (
                <span
                  key={k}
                  className="absolute inset-0 flex items-center justify-center"
                  style={interactionIcon(k === iconKey, reduced)}
                >
                  {icons[k]}
                </span>
              ))}
            </span>
            <div className="min-w-0">
              <p className="leading-5 text-label text-foreground">
                <TextMorph animateWidth={false}>{title ?? preset.title}</TextMorph>
              </p>
              <p className="leading-5 text-caption text-muted-foreground">
                <TextMorph animateWidth={false}>{description ?? preset.description}</TextMorph>
                {kind === 'rate-limit' && description === undefined && resetAt !== undefined && (
                  <Reveal show={counting && left !== undefined} reduced={reduced}>
                    <span aria-hidden="true">
                      &nbsp;
                      {left !== undefined && <Countdown ms={left} reduced={reduced} />}.
                    </span>
                    {resetsAt && counting && (
                      <span className="sr-only">
                        {' '}
                        {labels?.atPrefix ?? 'at'} {resetsAt}
                      </span>
                    )}
                  </Reveal>
                )}
                {kind === 'offline' && (
                  <Reveal show={retrying} reduced={reduced}>
                    <span className="ml-xs inline-flex items-center gap-xs text-foreground/70">
                      <span
                        aria-hidden="true"
                        className={`size-[0.375rem] rounded-full bg-accent motion-reduce:animate-none ${
                          retrying ? 'animate-[ui-breathe_1.4s_ease-in-out_infinite]' : ''
                        }`}
                      />
                      {labels?.reconnecting ?? 'Reconnecting'}
                    </span>
                  </Reveal>
                )}
              </p>
              {details && (
                <>
                  <button
                    type="button"
                    aria-expanded={detailsOpen}
                    aria-controls={detailsId}
                    onClick={() => setDetailsOpen((o) => !o)}
                    className={`mt-xs flex cursor-pointer items-center gap-2xs rounded-sm text-caption text-muted-foreground transition-colors hover:text-foreground ${INTERACTION_FOCUS}`}
                  >
                    <TextMorph>
                      {detailsOpen ? (labels?.hideDetails ?? 'Hide details') : (labels?.showDetails ?? 'Show details')}
                    </TextMorph>
                    <CaretDownIcon
                      aria-hidden="true"
                      className="size-[0.75rem] transition-transform duration-300 motion-reduce:transition-none"
                      style={{ transform: detailsOpen ? 'rotate(180deg)' : 'none', transitionTimingFunction: MORPH }}
                    />
                  </button>
                  <div
                    id={detailsId}
                    inert={!detailsOpen}
                    className="grid"
                    style={{
                      gridTemplateRows: detailsOpen ? '1fr' : '0fr',
                      opacity: detailsOpen ? 1 : 0,
                      transition: reduced
                        ? 'none'
                        : `grid-template-rows 420ms ${MORPH}, opacity ${detailsOpen ? '320ms' : '160ms'} ${MORPH}`,
                    }}
                  >
                    <div className="min-h-0 overflow-hidden">
                      <p className="leading-5 pt-2xs text-caption break-all text-muted-foreground">{details}</p>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-xs pl-[1.75rem] @[36rem]:pl-0">
            {(kind === 'error' || kind === 'offline') && onRetry && (
              <StatusButton
                variant="outline"
                size="sm"
                icon={<ArrowCounterClockwiseIcon />}
                status={retrying ? 'pending' : 'idle'}
                labels={
                  kind === 'offline'
                    ? { idle: labels?.offlineIdle ?? 'Try now', pending: labels?.offlinePending ?? 'Trying' }
                    : { idle: labels?.retryIdle ?? 'Retry', pending: labels?.retryPending ?? 'Retrying' }
                }
                onClick={onRetry}
              />
            )}
            {kind === 'rate-limit' && onUpgrade && (
              <Reveal show={!ready} reduced={reduced}>
                <span className="block p-[0.125rem]">
                  <button type="button" inert={ready} onClick={onUpgrade} className={PRIMARY}>
                    {upgradeLabel}
                  </button>
                </span>
              </Reveal>
            )}
            {kind === 'context' && onNewChat && (
              <button type="button" onClick={onNewChat} className={SECONDARY}>
                {labels?.newChat ?? 'New chat'}
              </button>
            )}
            {kind === 'context' && onSummarize && (
              <button type="button" onClick={onSummarize} className={PRIMARY}>
                {labels?.summarize ?? 'Continue with summary'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
