import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  type Ref,
} from 'react';
import { useReducedMotion } from 'motion/react';
import { LiquidTabs } from '../components/ui/liquid-tabs.tsx';
import * as m from '../paraglide/messages.js';
import { useOptionalAssistantState } from './assistant-state.tsx';
import { ChatView } from './chat-view.tsx';
import { InboxThread } from './inbox-thread.tsx';
import { InboxView, type InboxItem, type InboxSpecialistInfo } from './inbox-view.tsx';

export type DeskAssistantPanelProps = {
  onClose: () => void;
  bottomOffset?: number;
  panelRef?: Ref<HTMLElement>;
  openSettled: boolean;
  contentReady: boolean;
  inboxItems: readonly InboxItem[];
  inboxUnreadCount: number;
  inboxUnreadByWriter?: Readonly<Record<string, number>>;
  inboxLoading?: boolean;
  inboxSpecialists?: readonly InboxSpecialistInfo[];
};

const WIDTH_STORAGE_KEY = 'hub.assistant.width';
const MIN_WIDTH_REM = 22;
const MAX_WIDTH_REM = 48;
const MAX_VIEWPORT_FRACTION = 0.45;
const FALLBACK_WIDTH_REM = 23.333333;
const STEP_REM = 1;
const SHIFT_STEP_REM = 4;

type ViewportMetrics = { width: number; height: number; rootFontSize: number };
type ResizeMode = 'drag' | 'step' | 'reset' | null;

// The default is the CSS token, so it follows the per-breakpoint value in index.css.
function defaultWidthRem(): number {
  const token = getComputedStyle(document.documentElement).getPropertyValue('--spacing-assistant-panel').trim();
  const rem = token.endsWith('rem') ? Number.parseFloat(token) : Number.NaN;
  return Number.isFinite(rem) ? rem : FALLBACK_WIDTH_REM;
}

function maxWidthRem(viewportWidth: number, rootFontSize: number): number {
  return Math.max(MIN_WIDTH_REM, Math.min(MAX_WIDTH_REM, (viewportWidth * MAX_VIEWPORT_FRACTION) / rootFontSize));
}

function clampWidthRem(value: number, viewportWidth: number, rootFontSize: number): number {
  const max = maxWidthRem(viewportWidth, rootFontSize);
  return Math.min(max, Math.max(MIN_WIDTH_REM, value));
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function readViewportMetrics(): ViewportMetrics {
  if (typeof window === 'undefined') return { width: 1440, height: 900, rootFontSize: 16 };
  const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return { width: window.innerWidth, height: window.innerHeight, rootFontSize };
}

function loadStoredWidthRem(metrics: ViewportMetrics): number | null {
  try {
    const raw = window.localStorage.getItem(WIDTH_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return null;
    return clampWidthRem(parsed, metrics.width, metrics.rootFontSize);
  } catch {
    return null;
  }
}

function saveStoredWidthRem(value: number | null) {
  try {
    if (value === null) window.localStorage.removeItem(WIDTH_STORAGE_KEY);
    else window.localStorage.setItem(WIDTH_STORAGE_KEY, String(roundTenth(value)));
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

/** Right-side desk drawer combining the assistant conversation and the inbox inside LiquidTabs. */
export function DeskAssistantPanel({
  onClose,
  bottomOffset,
  panelRef,
  openSettled,
  contentReady,
  inboxItems,
  inboxUnreadCount,
  inboxUnreadByWriter,
  inboxLoading = false,
  inboxSpecialists = [],
}: DeskAssistantPanelProps) {
  const reduced = useReducedMotion();
  const [tab, setTab] = useState<'chat' | 'inbox'>('chat');
  const [tabDirection, setTabDirection] = useState<1 | -1>(1);
  const [selectedWriter, setSelectedWriter] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<ViewportMetrics>(readViewportMetrics);
  const [customWidthRem, setCustomWidthRem] = useState<number | null>(() => loadStoredWidthRem(metrics));
  const [resizeMode, setResizeMode] = useState<ResizeMode>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidthRem: number; latestRem: number } | null>(null);
  const barAsks = useOptionalAssistantState()?.barAsks ?? 0;
  const [seenBarAsks, setSeenBarAsks] = useState(barAsks);
  if (barAsks !== seenBarAsks) {
    setSeenBarAsks(barAsks);
    setTabDirection(-1);
    setTab('chat');
    setSelectedWriter(null);
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    function onResize() {
      const next = readViewportMetrics();
      setMetrics(next);
      setCustomWidthRem((prev) => (prev === null ? null : clampWidthRem(prev, next.width, next.rootFontSize)));
    }
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const currentMaxRem = maxWidthRem(metrics.width, metrics.rootFontSize);
  const defaultRem = defaultWidthRem();
  const effectiveWidthRem =
    customWidthRem === null ? defaultRem : clampWidthRem(customWidthRem, metrics.width, metrics.rootFontSize);

  const showingThread = tab === 'inbox' && selectedWriter !== null;

  function applyWidth(nextRem: number, mode: ResizeMode, persist: boolean) {
    const clamped = clampWidthRem(nextRem, metrics.width, metrics.rootFontSize);
    setResizeMode(mode);
    setCustomWidthRem(clamped);
    if (persist) saveStoredWidthRem(clamped);
    return clamped;
  }

  function resetWidth() {
    saveStoredWidthRem(null);
    if (customWidthRem === null || reduced) {
      setCustomWidthRem(null);
      setResizeMode(null);
      return;
    }
    setResizeMode('reset');
    setCustomWidthRem(defaultWidthRem());
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const startWidthRem = effectiveWidthRem;
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidthRem, latestRem: startWidthRem };
    setResizeMode('drag');
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaPx = drag.startX - event.clientX;
    drag.latestRem = applyWidth(drag.startWidthRem + deltaPx / metrics.rootFontSize, 'drag', false);
  }

  function handlePointerEnd(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    saveStoredWidthRem(drag.latestRem);
    dragRef.current = null;
    setResizeMode(null);
  }

  function handleSeparatorKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? SHIFT_STEP_REM : STEP_REM;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      applyWidth(effectiveWidthRem + step, 'step', true);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      applyWidth(effectiveWidthRem - step, 'step', true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      applyWidth(MIN_WIDTH_REM, 'step', true);
    } else if (event.key === 'End') {
      event.preventDefault();
      applyWidth(currentMaxRem, 'step', true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      resetWidth();
    }
  }

  return (
    <aside
      ref={panelRef}
      aria-label={m.assistant_title()}
      data-assistant-panel
      data-glass={openSettled ? 'true' : undefined}
      data-resize-mode={resizeMode ?? undefined}
      onTransitionEnd={(event) => {
        if (event.target !== event.currentTarget || event.propertyName !== 'width') return;
        if (resizeMode === 'reset') {
          setCustomWidthRem(null);
          setResizeMode(null);
        }
      }}
      style={{
        bottom: bottomOffset,
        width: customWidthRem === null ? undefined : `${customWidthRem}rem`,
      }}
      className="desk-assistant-panel fixed top-xl right-xl bottom-xl z-50 flex w-assistant-panel flex-col overflow-hidden rounded-xl border border-border"
    >
      <div
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an interactive window splitter (W3C APG) needs focus and key handlers; <hr> is flagged as non-interactive
        role="separator"
        aria-orientation="vertical"
        aria-label={m.assistant_panel_width()}
        aria-valuemin={MIN_WIDTH_REM}
        aria-valuemax={roundTenth(currentMaxRem)}
        aria-valuenow={roundTenth(effectiveWidthRem)}
        aria-valuetext={`${roundTenth(effectiveWidthRem)} rem`}
        tabIndex={0}
        data-dragging={resizeMode === 'drag' ? 'true' : undefined}
        className="desk-assistant-resize"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onDoubleClick={resetWidth}
        onKeyDown={handleSeparatorKeyDown}
      />

      {contentReady ? (
        showingThread ? (
          <InboxThread
            writer={selectedWriter}
            items={inboxItems}
            unreadByWriter={inboxUnreadByWriter}
            specialists={inboxSpecialists}
            mode="panel"
            onBack={() => setSelectedWriter(null)}
            onClose={onClose}
          />
        ) : (
          <ChatView
            mode="panel"
            autoFocusReady={openSettled}
            animateEntrance={!openSettled}
            tabKey={tab}
            tabDirection={tabDirection}
            onClose={onClose}
            headerSlot={
              <LiquidTabs
                label={m.assistant_title()}
                size="md"
                value={tab}
                onValueChange={(next) => {
                  const target = next === 'inbox' ? 'inbox' : 'chat';
                  if (target !== tab) setTabDirection(target === 'inbox' ? 1 : -1);
                  setTab(target);
                  if (target !== 'inbox') setSelectedWriter(null);
                }}
                tabs={[
                  { value: 'chat', label: m.chat_tab() },
                  { value: 'inbox', label: m.inbox_tab(), count: inboxUnreadCount > 0 ? inboxUnreadCount : undefined },
                ]}
              />
            }
            hideNewConversation={tab === 'inbox'}
            contentSlot={
              tab === 'inbox' ? (
                <InboxView
                  items={inboxItems}
                  unreadByWriter={inboxUnreadByWriter}
                  isLoading={inboxLoading}
                  onSelectWriter={setSelectedWriter}
                  specialists={inboxSpecialists}
                />
              ) : undefined
            }
          />
        )
      ) : null}
    </aside>
  );
}
