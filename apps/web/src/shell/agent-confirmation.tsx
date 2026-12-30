import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  CaretDownIcon,
  CaretUpIcon,
  CheckCircleIcon,
  ClockIcon,
  RobotIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { HoldButton } from '../components/hold-button.tsx';
import { Button } from '../components/ui/button.tsx';
import { Dialog } from '../components/ui/dialog.tsx';
import { useTRPC } from '../lib/trpc.ts';
import { isDialogOpen } from '../lib/typing-target.ts';
import { useNow } from '../lib/use-now.ts';
import { m } from '../paraglide/messages.js';
import {
  confirmationData,
  confirmationFailureDetail,
  confirmationLabel,
  confirmationSpeaker,
  formatCountdown,
  isConfirmationDrawnInChat,
  sortPendingConfirmations,
  type ConfirmationEntry,
  type ConfirmationView,
} from './confirmation-utils.ts';

type ConfirmationResultState = 'answering' | 'confirmed' | 'failed' | 'expired';

interface HeldConfirmation {
  item: ConfirmationEntry;
  state: ConfirmationResultState;
  error?: string;
}

export interface AgentConfirmationSurface {
  /** Active confirmation for non-modal surfaces (phone pill, Deck, dock); null when none or drawn in chat/modal. */
  active: {
    item: ConfirmationEntry;
    state: 'pending' | 'answering' | 'confirmed' | 'failed' | 'expired';
    error?: string;
    total: number;
    speaker: string;
    label: string;
    now: number;
    data: { hasData: boolean; text: string };
    detailsOpen: boolean;
  } | null;
  toggleDetails: (id: string) => void;
  confirm: (item: ConfirmationEntry) => Promise<void>;
  deny: (item: ConfirmationEntry) => void;
  dismiss: () => void;
}

const DEFAULT_VIEW: ConfirmationView = { chatVisible: false, writer: null };
const CONFIRMED_MS = 2000;
const EXPIRED_MS = 8000;

const AgentConfirmationContext = createContext<AgentConfirmationSurface | null>(null);

export function useAgentConfirmation(): AgentConfirmationSurface {
  const value = useContext(AgentConfirmationContext);
  if (!value) throw new Error('useAgentConfirmation requires AgentConfirmationProvider');
  return value;
}

function detailsPanelStyle() {
  return { maxHeight: 'calc(8lh + 2 * var(--spacing-sm))' };
}

function ConfirmationDetails({ action, text, className = '' }: { action: string; text: string; className?: string }) {
  const content = text ? `${action}\n${text}` : action;
  return (
    <pre
      style={detailsPanelStyle()}
      className={`m-0 overflow-auto rounded-lg bg-background p-sm text-code break-words whitespace-pre-wrap text-foreground ${className}`}
    >
      {content}
    </pre>
  );
}

/** Stacked confirmation card used inside the phone pill, the Deck, the fallback Dialog, and above the open palette. */
export function AgentConfirmationStacked({
  surface,
  className = '',
  compact = false,
}: {
  surface: AgentConfirmationSurface;
  className?: string;
  compact?: boolean;
}) {
  const active = surface.active;
  if (!active) return null;
  const { item, state, error, total, speaker, label, now, data, detailsOpen } = active;
  const pad = compact ? 'p-xs' : 'px-md pt-md pb-sm';

  if (state === 'confirmed' || state === 'failed' || state === 'expired') {
    const Icon = state === 'confirmed' ? CheckCircleIcon : state === 'failed' ? WarningCircleIcon : ClockIcon;
    const title =
      state === 'confirmed'
        ? label
        : state === 'failed'
          ? m.confirmation_failed({ label })
          : m.confirmation_expired({ label });
    const subtitle =
      state === 'confirmed'
        ? m.confirmation_confirmed()
        : state === 'failed'
          ? (error ?? m.confirmation_failed_generic())
          : m.confirmation_expired_detail();
    const tone = state === 'failed' ? 'text-danger' : state === 'confirmed' ? 'text-success' : 'text-muted-foreground';
    return (
      <fieldset
        data-confirmation-card
        aria-label={m.confirmation_title()}
        className={`m-0 flex min-w-0 flex-col gap-sm border-0 ${pad} ${className}`}
      >
        <div className="flex min-w-0 items-center gap-sm">
          <Icon aria-hidden="true" className={`size-icon-lg shrink-0 ${tone}`} />
          <div className="min-w-0 flex-1">
            <p className="m-0 text-body font-medium break-words text-foreground">{title}</p>
            <p className="m-0 text-caption break-words text-muted-foreground">{subtitle}</p>
          </div>
        </div>
        {state === 'failed' && (
          <div className="flex gap-xs">
            <Button variant="outline" size="lg" className="flex-1" onClick={surface.dismiss}>
              {m.confirmation_dismiss()}
            </Button>
          </div>
        )}
      </fieldset>
    );
  }

  return (
    <fieldset
      data-confirmation-card
      aria-label={m.confirmation_title()}
      className={`m-0 flex min-w-0 flex-col gap-sm border-0 ${pad} ${className}`}
    >
      <div className="flex min-w-0 items-center gap-xs text-caption text-muted-foreground">
        <RobotIcon aria-hidden="true" className="size-icon-sm shrink-0" />
        <span className="min-w-0 flex-1 truncate">{m.confirmation_asks({ name: speaker })}</span>
        {total > 1 && <span className="shrink-0 tabular-nums">{m.confirmation_count({ index: 1, total })}</span>}
        <span className="shrink-0 text-foreground tabular-nums">{formatCountdown(item.expiresAt, now)}</span>
      </div>
      <p className="m-0 text-title leading-snug font-semibold break-words text-foreground">{label}</p>
      {data.hasData ? (
        <ConfirmationDetails action={item.action} text={data.text} />
      ) : (
        <>
          <button
            // raw-button: quiet disclosure toggle inside the confirmation pill
            type="button"
            aria-expanded={detailsOpen}
            onClick={() => surface.toggleDetails(item.id)}
            className="-my-xs flex min-h-touch cursor-pointer items-center gap-2xs self-start text-label text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span>{m.confirmation_details()}</span>
            {detailsOpen ? (
              <CaretUpIcon aria-hidden="true" className="size-icon-sm shrink-0" />
            ) : (
              <CaretDownIcon aria-hidden="true" className="size-icon-sm shrink-0" />
            )}
          </button>
          {detailsOpen && <ConfirmationDetails action={item.action} text={data.text} />}
        </>
      )}
      <div className="flex min-w-0 items-center gap-xs">
        <Button variant="outline" size="lg" className="shrink-0" onClick={() => surface.deny(item)}>
          {m.confirmation_deny()}
        </Button>
        <HoldButton
          key={item.id}
          label={m.confirmation_confirm_hold()}
          idle={m.confirmation_confirm()}
          done={m.confirmation_confirmed()}
          onConfirm={() => surface.confirm(item)}
          className="min-w-0 flex-1"
        />
      </div>
    </fieldset>
  );
}

const DOCK_DETAILS_ID = 'agent-confirmation-details';

/** What the request runs, as wide as the dock and above its row; the row's group points to it. */
export function AgentConfirmationDockDetails({ surface }: { surface: AgentConfirmationSurface }) {
  const active = surface.active;
  if (!active || (active.state !== 'pending' && active.state !== 'answering')) return null;
  if (!active.data.hasData && !active.detailsOpen) return null;
  return (
    <div id={DOCK_DETAILS_ID} className="mb-xs border-b border-dashed border-border pb-xs">
      <ConfirmationDetails action={active.item.action} text={active.data.text} />
    </div>
  );
}

/** Single-row confirmation used inside the desk dock detail area. */
export function AgentConfirmationDockRow({ surface }: { surface: AgentConfirmationSurface }) {
  const active = surface.active;
  if (!active) return null;
  const { item, state, error, total, speaker, label, now, data, detailsOpen } = active;
  const showDetails = data.hasData || detailsOpen;

  if (state === 'confirmed' || state === 'failed' || state === 'expired') {
    const Icon = state === 'confirmed' ? CheckCircleIcon : state === 'failed' ? WarningCircleIcon : ClockIcon;
    const title =
      state === 'confirmed'
        ? label
        : state === 'failed'
          ? m.confirmation_failed({ label })
          : m.confirmation_expired({ label });
    const subtitle =
      state === 'confirmed'
        ? m.confirmation_confirmed()
        : state === 'failed'
          ? (error ?? m.confirmation_failed_generic())
          : m.confirmation_expired_detail();
    const tone = state === 'failed' ? 'text-danger' : state === 'confirmed' ? 'text-success' : 'text-muted-foreground';
    return (
      <fieldset
        data-confirmation-card
        aria-label={m.confirmation_title()}
        className="m-0 flex min-h-touch min-w-0 flex-1 items-center gap-sm border-0 p-0"
      >
        <Icon aria-hidden="true" className={`size-icon shrink-0 ${tone}`} />
        <div className="min-w-0 flex-1">
          <p className="m-0 truncate text-label font-semibold text-foreground">{title}</p>
          <p className="m-0 truncate text-caption text-muted-foreground">{subtitle}</p>
        </div>
        {state === 'failed' && (
          <Button variant="outline" size="lg" className="shrink-0" onClick={surface.dismiss}>
            {m.confirmation_dismiss()}
          </Button>
        )}
      </fieldset>
    );
  }

  return (
    <fieldset
      data-confirmation-card
      aria-label={m.confirmation_title()}
      aria-describedby={showDetails ? DOCK_DETAILS_ID : undefined}
      className="m-0 min-w-0 flex-1 border-0 p-0"
    >
      <div className="flex min-w-0 items-center gap-sm">
        <RobotIcon aria-hidden="true" className="size-icon shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="m-0 truncate text-label font-semibold text-foreground">{label}</p>
          <p className="m-0 truncate text-caption text-muted-foreground">
            {total > 1
              ? `${m.confirmation_count({ index: 1, total })}, ${m.confirmation_asks({ name: speaker })}`
              : m.confirmation_asks({ name: speaker })}
          </p>
        </div>
        <span className="shrink-0 text-label text-foreground tabular-nums">{formatCountdown(item.expiresAt, now)}</span>
        {!data.hasData && (
          <Button
            variant="ghost"
            size="lg"
            aria-expanded={detailsOpen}
            className="shrink-0 gap-2xs text-muted-foreground"
            onClick={() => surface.toggleDetails(item.id)}
          >
            <span>{m.confirmation_details()}</span>
            {detailsOpen ? (
              <CaretDownIcon aria-hidden="true" className="size-icon-sm shrink-0" />
            ) : (
              <CaretUpIcon aria-hidden="true" className="size-icon-sm shrink-0" />
            )}
          </Button>
        )}
        <Button variant="outline" size="lg" className="shrink-0" onClick={() => surface.deny(item)}>
          {m.confirmation_deny()}
        </Button>
        <HoldButton
          key={item.id}
          label={m.confirmation_confirm_hold()}
          idle={m.confirmation_confirm()}
          done={m.confirmation_confirmed()}
          onConfirm={() => surface.confirm(item)}
          className="shrink-0"
        />
      </div>
    </fieldset>
  );
}

interface PendingSnapshot {
  seenIds: ReadonlySet<string>;
  prevPending: ReadonlyMap<string, ConfirmationEntry>;
  modalIds: readonly string[];
  expiredItem: ConfirmationEntry | null;
}

const EMPTY_SNAPSHOT: PendingSnapshot = {
  seenIds: new Set(),
  prevPending: new Map(),
  modalIds: [],
  expiredItem: null,
};

function snapshotArrival() {
  return { modalNow: isDialogOpen(), nowMs: Date.now() };
}

function reducePendingSnapshot(
  prev: PendingSnapshot,
  entries: readonly ConfirmationEntry[] | undefined,
  modalNow: boolean,
  nowMs: number,
  dismissedExpiredIds: readonly string[],
): PendingSnapshot {
  const list = sortPendingConfirmations(entries);
  const nextSeen = new Set(prev.seenIds);
  const nextMap = new Map<string, ConfirmationEntry>();
  const newModalIds: string[] = [];
  for (const entry of list) {
    nextMap.set(entry.id, entry);
    if (!nextSeen.has(entry.id)) {
      nextSeen.add(entry.id);
      if (modalNow) newModalIds.push(entry.id);
    }
  }
  let expiredCandidate = prev.expiredItem;
  if (!expiredCandidate) {
    for (const [id, prevEntry] of prev.prevPending) {
      if (!nextMap.has(id) && nowMs >= prevEntry.expiresAt && !dismissedExpiredIds.includes(id)) {
        expiredCandidate = prevEntry;
        break;
      }
    }
  }
  return {
    seenIds: nextSeen,
    prevPending: nextMap,
    modalIds: newModalIds.length > 0 ? [...prev.modalIds, ...newModalIds] : prev.modalIds,
    expiredItem: expiredCandidate,
  };
}

/**
 * Single owner of the live `confirmations.onPending` stream for the phone pill, the Deck, the dock, and the
 * modal fallback (when a native dialog was already open at arrival). Chat-drawn requests are skipped here.
 */
export function AgentConfirmationProvider({
  view = DEFAULT_VIEW,
  children,
}: {
  view?: ConfirmationView;
  children: ReactNode;
}) {
  const trpc = useTRPC();
  const clearTimerRef = useRef<number | null>(null);
  const expiredTimerRef = useRef<number | null>(null);
  const [snapshot, setSnapshot] = useState<PendingSnapshot>(EMPTY_SNAPSHOT);
  const [held, setHeld] = useState<HeldConfirmation | null>(null);
  const [dismissedExpiredIds, setDismissedExpiredIds] = useState<string[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [announced, setAnnounced] = useState<{ id: string; text: string } | null>(null);

  const pendingQuery = useSubscription(
    trpc.confirmations.onPending.subscriptionOptions(undefined, {
      onData(entries) {
        const { modalNow, nowMs } = snapshotArrival();
        setSnapshot((prev) => reducePendingSnapshot(prev, entries, modalNow, nowMs, dismissedExpiredIds));
      },
    }),
  );

  const confirmMutation = useMutation(trpc.confirmations.confirm.mutationOptions({ meta: { inlineError: true } }));
  const denyMutation = useMutation(trpc.confirmations.deny.mutationOptions());

  const allPending = sortPendingConfirmations(pendingQuery.data);
  const modalSet = new Set(snapshot.modalIds);
  const dismissedSet = new Set(dismissedExpiredIds);

  // An item captured on arrival while a dialog was open stays eligible for the modal fallback.
  const routedPending = allPending.filter((entry) => modalSet.has(entry.id) || !isConfirmationDrawnInChat(entry, view));
  const liveCandidate = routedPending[0] ?? null;

  const countdownTarget =
    held && held.state !== 'answering'
      ? null
      : held?.state === 'answering'
        ? held.item.expiresAt
        : liveCandidate
          ? liveCandidate.expiresAt
          : null;
  const now = useNow(countdownTarget);

  const liveExpired =
    !held && liveCandidate !== null && now >= liveCandidate.expiresAt && !dismissedSet.has(liveCandidate.id)
      ? liveCandidate
      : null;

  // An expiry yields at once to another pending request.
  const nextUnexpired = routedPending.find((entry) => now < entry.expiresAt && !dismissedSet.has(entry.id)) ?? null;
  const activeExpired =
    !held && !nextUnexpired
      ? (liveExpired ??
        (snapshot.expiredItem && !dismissedSet.has(snapshot.expiredItem.id) ? snapshot.expiredItem : null))
      : null;

  useEffect(() => {
    return () => {
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
      if (expiredTimerRef.current !== null) window.clearTimeout(expiredTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!activeExpired) return undefined;
    const id = activeExpired.id;
    const timer = window.setTimeout(() => {
      setDismissedExpiredIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
      setSnapshot((prev) => (prev.expiredItem?.id === id ? { ...prev, expiredItem: null } : prev));
    }, EXPIRED_MS);
    expiredTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (expiredTimerRef.current === timer) expiredTimerRef.current = null;
    };
  }, [activeExpired]);

  const displayItem = held ? held.item : activeExpired ? activeExpired : nextUnexpired;
  const displayState: 'pending' | ConfirmationResultState | null = held
    ? held.state
    : activeExpired
      ? 'expired'
      : nextUnexpired
        ? 'pending'
        : null;

  const speaker = displayItem ? confirmationSpeaker(displayItem.name, m.confirmation_assistant()) : '';
  const label = displayItem ? confirmationLabel(displayItem) : '';

  useEffect(() => {
    if (!displayItem || displayState !== 'pending') return undefined;
    if (announced?.id === displayItem.id) return undefined;
    const text = m.confirmation_announced({ name: speaker, label });
    const timer = window.setTimeout(() => {
      setAnnounced({ id: displayItem.id, text });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [announced?.id, displayItem, displayState, label, speaker]);

  function scheduleClearHeld(id: string, ms: number) {
    if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
    clearTimerRef.current = window.setTimeout(() => {
      setHeld((current) => (current?.item.id === id ? null : current));
      clearTimerRef.current = null;
    }, ms);
  }

  function releaseModal(id: string) {
    setSnapshot((prev) =>
      prev.modalIds.includes(id) ? { ...prev, modalIds: prev.modalIds.filter((entry) => entry !== id) } : prev,
    );
  }

  function toggleDetails(id: string) {
    setExpandedId((prev) => (prev === id ? null : id));
  }

  async function handleConfirm(item: ConfirmationEntry) {
    setHeld({ item, state: 'answering' });
    try {
      await confirmMutation.mutateAsync({ id: item.id, confirmed: true });
      setHeld({ item, state: 'confirmed' });
      scheduleClearHeld(item.id, CONFIRMED_MS);
    } catch (error) {
      // The extraction dialog under this one says itself why it failed, more precisely.
      if (item.name === 'extractor' && modalSet.has(item.id)) {
        releaseModal(item.id);
        setHeld(null);
        return;
      }
      setHeld({
        item,
        state: 'failed',
        error: confirmationFailureDetail(error, {
          offline: m.confirmation_failed_offline(),
          generic: m.confirmation_failed_generic(),
        }),
      });
    }
  }

  function handleDeny(item: ConfirmationEntry) {
    void denyMutation.mutateAsync({ id: item.id }).then(
      () => {
        setHeld((current) => (current?.item.id === item.id ? null : current));
        releaseModal(item.id);
      },
      () => {
        // Keep visible if the server could not be reached; if it settled elsewhere, onPending drops it.
      },
    );
  }

  function handleDismiss() {
    if (!held) return;
    releaseModal(held.item.id);
    setHeld(null);
  }

  const activeInfo =
    displayItem && displayState
      ? {
          item: displayItem,
          state: displayState,
          error: held?.error,
          total: routedPending.length,
          speaker,
          label,
          now,
          data: confirmationData(displayItem.input),
          detailsOpen: expandedId === displayItem.id,
        }
      : null;

  const isModalActive = activeInfo !== null && modalSet.has(activeInfo.item.id);
  const surface: AgentConfirmationSurface = {
    active: isModalActive ? null : activeInfo,
    toggleDetails,
    confirm: handleConfirm,
    deny: handleDeny,
    dismiss: handleDismiss,
  };
  const modalSurface: AgentConfirmationSurface = {
    active: isModalActive ? activeInfo : null,
    toggleDetails,
    confirm: handleConfirm,
    deny: handleDeny,
    dismiss: handleDismiss,
  };

  return (
    <AgentConfirmationContext.Provider value={surface}>
      <output aria-live="polite" aria-atomic="true" className="sr-only">
        {announced?.text ?? ''}
      </output>
      {children}
      {isModalActive && activeInfo && (
        <Dialog
          open
          title={m.confirmation_title()}
          closeLabel={m.confirmation_close()}
          onOpenChange={(open) => {
            if (!open) {
              // Closing the fallback dialog leaves the request waiting in the pill or dock without denying it.
              releaseModal(activeInfo.item.id);
            }
          }}
        >
          <AgentConfirmationStacked surface={modalSurface} compact />
        </Dialog>
      )}
    </AgentConfirmationContext.Provider>
  );
}
