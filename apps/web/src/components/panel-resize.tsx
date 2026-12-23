import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  type RefObject,
  type TransitionEvent,
} from 'react';
import { useReducedMotion } from 'motion/react';
import * as m from '../paraglide/messages.js';

const STEP_REM = 1;
const SHIFT_STEP_REM = 4;

type BoundsMetrics = { width: number; rootFontSize: number; defaultRem: number };
type ResizeMode = 'drag' | 'step' | 'reset' | null;

export type UsePanelResizeOptions = {
  storageKey: string;
  minRem: number;
  maxRem?: number;
  /** Maximum fraction of the measured container (or viewport) width. */
  maxFraction: number;
  /** Default width in rem (or fallback when defaultCssVar is unset). */
  defaultRem: number;
  /** Optional CSS custom property on :root holding a responsive default width in rem. */
  defaultCssVar?: string;
  /** Container whose width caps the panel; defaults to the viewport. */
  containerRef?: RefObject<HTMLElement | null>;
};

export type PanelResizeHandleProps = {
  minRem: number;
  maxRem: number;
  valueRem: number;
  dragging: boolean;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLDivElement>) => void;
  onDoubleClick: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
};

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function readDefaultRem(fallback: number, cssVar?: string): number {
  if (!cssVar || typeof window === 'undefined') return fallback;
  const token = getComputedStyle(document.documentElement).getPropertyValue(cssVar).trim();
  const rem = token.endsWith('rem') ? Number.parseFloat(token) : Number.NaN;
  return Number.isFinite(rem) ? rem : fallback;
}

function readBoundsMetrics(
  containerRef: RefObject<HTMLElement | null> | undefined,
  defaultRem: number,
  defaultCssVar?: string,
): BoundsMetrics {
  if (typeof window === 'undefined') return { width: 1440, rootFontSize: 16, defaultRem };
  const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const width = containerRef?.current?.getBoundingClientRect().width ?? window.innerWidth;
  return { width, rootFontSize, defaultRem: readDefaultRem(defaultRem, defaultCssVar) };
}

function maxWidthRem(metrics: BoundsMetrics, minRem: number, maxFraction: number, maxRem?: number): number {
  const fractionRem = (metrics.width * maxFraction) / metrics.rootFontSize;
  const capped = maxRem === undefined ? fractionRem : Math.min(maxRem, fractionRem);
  return Math.max(minRem, capped);
}

function clampWidthRem(
  value: number,
  metrics: BoundsMetrics,
  minRem: number,
  maxFraction: number,
  maxRem?: number,
): number {
  const max = maxWidthRem(metrics, minRem, maxFraction, maxRem);
  return Math.min(max, Math.max(minRem, value));
}

function loadStoredWidthRem(storageKey: string): number | null {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return null;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function saveStoredWidthRem(storageKey: string, value: number | null) {
  try {
    if (value === null) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, String(roundTenth(value)));
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

/** Shared state and handlers for a right-anchored panel resized from its left edge. */
export function usePanelResize({
  storageKey,
  minRem,
  maxRem,
  maxFraction,
  defaultRem,
  defaultCssVar,
  containerRef,
}: UsePanelResizeOptions) {
  const reduced = useReducedMotion();
  const [metrics, setMetrics] = useState<BoundsMetrics>(() => readBoundsMetrics(undefined, defaultRem, defaultCssVar));
  const [customWidthRem, setCustomWidthRem] = useState<number | null>(() => loadStoredWidthRem(storageKey));
  const [resizeMode, setResizeMode] = useState<ResizeMode>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidthRem: number; latestRem: number } | null>(null);

  useEffect(() => {
    function sync() {
      setMetrics(readBoundsMetrics(containerRef, defaultRem, defaultCssVar));
    }
    window.addEventListener('resize', sync);
    const el = containerRef?.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', sync);
    }
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, [containerRef, defaultRem, defaultCssVar]);

  const currentMaxRem = maxWidthRem(metrics, minRem, maxFraction, maxRem);
  const effectiveWidthRem =
    customWidthRem === null ? metrics.defaultRem : clampWidthRem(customWidthRem, metrics, minRem, maxFraction, maxRem);

  function applyWidth(nextRem: number, mode: ResizeMode, persist: boolean) {
    const clamped = clampWidthRem(nextRem, metrics, minRem, maxFraction, maxRem);
    setResizeMode(mode);
    setCustomWidthRem(clamped);
    if (persist) saveStoredWidthRem(storageKey, clamped);
    return clamped;
  }

  function resetWidth() {
    saveStoredWidthRem(storageKey, null);
    if (customWidthRem === null || reduced || Math.abs(effectiveWidthRem - metrics.defaultRem) < 0.05) {
      setCustomWidthRem(null);
      setResizeMode(null);
      return;
    }
    setResizeMode('reset');
    setCustomWidthRem(metrics.defaultRem);
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const startWidthRem = effectiveWidthRem;
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidthRem, latestRem: startWidthRem };
    setResizeMode('drag');
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaPx = drag.startX - event.clientX;
    drag.latestRem = applyWidth(drag.startWidthRem + deltaPx / metrics.rootFontSize, 'drag', false);
  }

  function onPointerEnd(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    saveStoredWidthRem(storageKey, drag.latestRem);
    dragRef.current = null;
    setResizeMode(null);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? SHIFT_STEP_REM : STEP_REM;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      applyWidth(effectiveWidthRem + step, 'step', true);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      applyWidth(effectiveWidthRem - step, 'step', true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      applyWidth(minRem, 'step', true);
    } else if (event.key === 'End') {
      event.preventDefault();
      applyWidth(currentMaxRem, 'step', true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      resetWidth();
    }
  }

  function onTransitionEnd(event: TransitionEvent<HTMLElement>) {
    if (event.target !== event.currentTarget || event.propertyName !== 'width') return;
    if (resizeMode === 'reset') {
      setCustomWidthRem(null);
      setResizeMode(null);
    }
  }

  return {
    resizeMode,
    widthStyle: customWidthRem === null ? undefined : `${effectiveWidthRem}rem`,
    onTransitionEnd,
    handleProps: {
      minRem,
      maxRem: currentMaxRem,
      valueRem: effectiveWidthRem,
      dragging: resizeMode === 'drag',
      onPointerDown,
      onPointerMove,
      onPointerUp: onPointerEnd,
      onPointerCancel: onPointerEnd,
      onDoubleClick: resetWidth,
      onKeyDown,
    } satisfies PanelResizeHandleProps,
  };
}

/** Interactive vertical window splitter anchored to the left edge of a panel. */
export function PanelResizeHandle({
  minRem,
  maxRem,
  valueRem,
  dragging,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onDoubleClick,
  onKeyDown,
}: PanelResizeHandleProps) {
  return (
    <div
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an interactive window splitter (W3C APG) needs focus and key handlers; <hr> is flagged as non-interactive
      role="separator"
      aria-orientation="vertical"
      aria-label={m.assistant_panel_width()}
      aria-valuemin={minRem}
      aria-valuemax={roundTenth(maxRem)}
      aria-valuenow={roundTenth(valueRem)}
      aria-valuetext={`${roundTenth(valueRem)} rem`}
      tabIndex={0}
      data-dragging={dragging ? 'true' : undefined}
      className="panel-resize"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
    />
  );
}
