// Hairline UI components, MIT License. Copyright (c) 2026 Hairline UI.
// https://hairlineui.com/license#components
'use client';

import * as React from 'react';
import { ClockIcon, ProhibitIcon, ShieldWarningIcon } from '@phosphor-icons/react';
import { HoldButton } from '../hold-button.tsx';
import { NumberRoll } from './number-roll.tsx';
import { TextMorph } from './text-morph.tsx';
import { interactionIcon, INTERACTION_FOCUS, useInteractionReducedMotion } from './ui-interaction-motion.ts';

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ApprovalDetail {
  label: string;
  value: React.ReactNode;
}

export interface ApprovalCardLabels {
  pending?: string;
  approved?: string;
  denied?: string;
  expired?: string;
  neededPrefix?: string;
  timeLeftPrefix?: string;
}

export interface ApprovalCardProps extends Omit<React.FieldsetHTMLAttributes<HTMLFieldSetElement>, 'title'> {
  title: string;
  description?: string;
  details?: ApprovalDetail[];
  reason?: string;
  status?: ApprovalStatus;
  defaultStatus?: ApprovalStatus;
  onApprove?: () => void | Promise<void>;
  onDeny?: () => void;
  approveLabel?: string;
  holdLabel?: string;
  doneLabel?: string;
  denyLabel?: string;
  destructive?: boolean;
  /** Hub addition (step 195, proposals): a third button that opens `editor` in place of the details and buttons. */
  onEdit?: () => void;
  editLabel?: string;
  /** Hub addition: while true the card shows `editor` (it brings its own buttons) instead of details and actions. */
  editing?: boolean;
  editor?: React.ReactNode;
  /** Hub addition: approve with a plain tap, for a proposal; the hold stays for `danger`. */
  tapApprove?: boolean;
  /** Hub addition: why the last approval was refused, above the buttons. */
  error?: string;
  expiresAt?: number;
  onExpire?: () => void;
  labels?: ApprovalCardLabels;
}

const MORPH = 'cubic-bezier(0.16,1,0.3,1)';

const DEFAULT_STATUS_LABELS: Record<ApprovalStatus, string> = {
  pending: 'Needs your approval',
  approved: 'Approved',
  denied: 'Denied',
  expired: 'Expired',
};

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
          transition: drawn && !reduced ? `stroke-dashoffset 420ms ${MORPH} 160ms` : 'none',
        }}
      />
    </svg>
  );
}

export function ApprovalCard({
  title,
  description,
  details,
  reason,
  status,
  defaultStatus = 'pending',
  onApprove,
  onDeny,
  approveLabel = 'Approva',
  holdLabel,
  doneLabel = 'Fatto',
  denyLabel = 'Rifiuta',
  destructive = false,
  onEdit,
  editLabel = 'Modifica',
  editing = false,
  editor,
  tapApprove = false,
  error,
  expiresAt,
  onExpire,
  labels,
  className = '',
  ...props
}: ApprovalCardProps) {
  const reduced = useInteractionReducedMotion();
  const [ownStatus, setOwnStatus] = React.useState<ApprovalStatus>(defaultStatus);
  const current = status ?? ownStatus;
  const decided = current !== 'pending';
  const [now, setNow] = React.useState(expiresAt ?? 0);
  const cardRef = React.useRef<HTMLFieldSetElement>(null);
  const actionsRef = React.useRef<HTMLDivElement>(null);

  // An error makes the card taller after the chat has scrolled: bring the buttons back above the message field.
  React.useEffect(() => {
    if (error) actionsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  React.useEffect(() => {
    if (current !== 'pending' || expiresAt === undefined) return undefined;
    const tick = () => {
      const t = Date.now();
      setNow(t);
      if (t >= expiresAt) {
        if (status === undefined) setOwnStatus('expired');
        onExpire?.();
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [current, expiresAt, status, onExpire]);

  const statusLabels: Record<ApprovalStatus, string> = {
    pending: labels?.pending ?? DEFAULT_STATUS_LABELS.pending,
    approved: labels?.approved ?? DEFAULT_STATUS_LABELS.approved,
    denied: labels?.denied ?? DEFAULT_STATUS_LABELS.denied,
    expired: labels?.expired ?? DEFAULT_STATUS_LABELS.expired,
  };

  function focusCard() {
    if (cardRef.current?.contains(document.activeElement)) cardRef.current.focus({ preventScroll: true });
  }

  async function approve() {
    await onApprove?.();
    focusCard();
    if (status === undefined) setOwnStatus('approved');
  }

  function deny() {
    focusCard();
    if (status === undefined) setOwnStatus('denied');
    onDeny?.();
  }

  const left = expiresAt === undefined ? 0 : Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const icons: Record<ApprovalStatus, React.ReactNode> = {
    pending: <ShieldWarningIcon className="size-[0.875rem]" />,
    approved: (
      <span className="text-success">
        <DrawnCheck drawn={current === 'approved'} reduced={reduced} />
      </span>
    ),
    denied: <ProhibitIcon className="size-[0.875rem]" />,
    expired: <ClockIcon className="size-[0.875rem]" />,
  };
  const fold: React.CSSProperties = {
    gridTemplateRows: decided ? '0fr' : '1fr',
    transition: reduced ? 'none' : `grid-template-rows 480ms ${MORPH}`,
  };
  function fade(on: boolean): React.CSSProperties {
    return {
      opacity: on ? 1 : 0,
      filter: on ? 'none' : 'blur(4px)',
      transition: reduced
        ? 'none'
        : on
          ? `opacity 380ms ${MORPH} 120ms, filter 380ms ${MORPH} 120ms`
          : 'opacity 160ms ease-out, filter 160ms ease-out',
    };
  }

  return (
    <fieldset
      ref={cardRef}
      tabIndex={-1}
      aria-label={
        decided ? `${statusLabels[current]}: ${title}` : `${labels?.neededPrefix ?? statusLabels.pending}: ${title}`
      }
      className={`min-w-0 animate-[ui-fade-up_320ms_cubic-bezier(0.23,1,0.32,1)_both] rounded-lg border bg-card outline-none motion-reduce:animate-none ${
        destructive && !decided ? 'border-danger/35' : 'border-border'
      } ${className}`}
      style={{
        padding: decided ? '0.625rem 0.75rem' : '1rem',
        transition: reduced ? 'none' : `padding 480ms ${MORPH}`,
      }}
      {...props}
    >
      <div className="flex min-w-0 items-center gap-xs text-caption font-medium">
        <span
          aria-hidden="true"
          className={`relative flex size-[0.875rem] shrink-0 items-center justify-center transition-colors duration-300 ${
            decided ? 'text-foreground/70' : destructive ? 'text-danger' : 'text-muted-foreground'
          }`}
        >
          {(Object.keys(icons) as ApprovalStatus[]).map((s) => (
            <span
              key={s}
              className="absolute inset-0 flex items-center justify-center"
              style={interactionIcon(s === current, reduced)}
            >
              {icons[s]}
            </span>
          ))}
        </span>
        <span
          className={`shrink-0 transition-colors duration-300 ${
            decided ? 'text-foreground' : destructive ? 'text-danger' : 'text-muted-foreground'
          }`}
        >
          <TextMorph>{statusLabels[current]}</TextMorph>
        </span>
        <span
          aria-hidden={!decided || undefined}
          className="grid min-w-0 flex-1"
          style={{
            gridTemplateColumns: decided ? '1fr' : '0fr',
            ...fade(decided),
            transition: reduced
              ? 'none'
              : `grid-template-columns 480ms ${MORPH}, ${
                  decided
                    ? `opacity 380ms ${MORPH} 160ms, filter 380ms ${MORPH} 160ms`
                    : 'opacity 160ms ease-out, filter 160ms ease-out'
                }`,
          }}
        >
          <span className="min-w-0 truncate font-normal text-muted-foreground">{title}</span>
        </span>
        {expiresAt !== undefined && (
          <span
            aria-hidden={decided || undefined}
            className="ml-auto grid shrink-0"
            style={{
              gridTemplateColumns: decided ? '0fr' : '1fr',
              ...fade(!decided),
              transition: reduced
                ? 'none'
                : `grid-template-columns 480ms ${MORPH}, opacity 160ms ease-out, filter 160ms ease-out`,
            }}
          >
            <span className="flex min-w-0 overflow-hidden font-normal text-muted-foreground tabular-nums">
              <span className="sr-only">{labels?.timeLeftPrefix ?? 'Tempo rimasto:'} </span>
              <NumberRoll value={Math.floor(left / 60)} duration={600} />
              <span aria-hidden="true">:</span>
              <NumberRoll value={left % 60} format={{ minimumIntegerDigits: 2 }} direction="down" duration={600} />
            </span>
          </span>
        )}
      </div>

      <div inert={decided} aria-hidden={decided || undefined} className="grid" style={fold}>
        <div className="min-h-0 overflow-hidden">
          <div style={fade(!decided)}>
            <p className="pt-xs text-label leading-snug text-foreground">{title}</p>
            {description && <p className="mt-2xs text-caption leading-relaxed text-muted-foreground">{description}</p>}

            {editing && editor ? (
              editor
            ) : (
              <>
                {details && details.length > 0 && (
                  <dl className="mt-sm grid grid-cols-[minmax(0,auto)_1fr] gap-x-md gap-y-xs rounded-sm bg-muted px-sm py-xs text-caption">
                    {details.map((d) => (
                      <React.Fragment key={d.label}>
                        <dt className="text-muted-foreground">{d.label}</dt>
                        <dd className="min-w-0 break-words text-foreground">{d.value}</dd>
                      </React.Fragment>
                    ))}
                  </dl>
                )}

                {reason && <p className="mt-sm text-caption leading-relaxed text-muted-foreground">{reason}</p>}

                {error && (
                  <p role="alert" className="mt-sm text-caption text-danger">
                    {error}
                  </p>
                )}

                <div ref={actionsRef} className="mt-md flex flex-wrap items-center justify-end gap-xs">
                  <button
                    type="button"
                    onClick={deny}
                    className={`min-h-touch cursor-pointer rounded-md border border-border px-md text-label font-medium text-foreground transition-colors hover:bg-muted ${INTERACTION_FOCUS}`}
                  >
                    {denyLabel}
                  </button>
                  {onEdit && (
                    <button
                      type="button"
                      onClick={onEdit}
                      className={`min-h-touch cursor-pointer rounded-md border border-border px-md text-label font-medium text-foreground transition-colors hover:bg-muted ${INTERACTION_FOCUS}`}
                    >
                      {editLabel}
                    </button>
                  )}
                  {tapApprove ? (
                    <button
                      type="button"
                      onClick={() => void approve()}
                      className={`min-h-touch cursor-pointer rounded-md bg-primary px-md text-label font-medium text-primary-foreground transition-opacity hover:opacity-90 ${INTERACTION_FOCUS}`}
                    >
                      {approveLabel}
                    </button>
                  ) : (
                    <HoldButton
                      label={holdLabel ?? approveLabel}
                      idle={approveLabel}
                      done={doneLabel}
                      onConfirm={approve}
                    />
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      <output className="sr-only">{decided ? `${statusLabels[current]}: ${title}` : ''}</output>
    </fieldset>
  );
}
