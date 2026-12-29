import { useEffect, useSyncExternalStore } from 'react';
import type { DayEntry } from './days.ts';

export type PendingCalendarHighlight = { id: string; day: string };

const HIGHLIGHT_MS = 1440;
const HIGHLIGHT_REDUCED_MS = 900;
const PENDING_MS = 10_000;

let pending: PendingCalendarHighlight | null = null;
let activeId: string | null = null;
let activeTimer: number | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function requestCalendarHighlight(id: string, day: string) {
  const request = { id, day };
  pending = request;
  // An event the page never draws (a filter hides its kind) must not move a later visit to its day.
  window.setTimeout(() => {
    if (pending === request) pending = null;
  }, PENDING_MS);
  notify();
}

function activateCalendarHighlight(id: string) {
  if (pending?.id !== id) return;
  pending = null;
  activeId = id;
  if (activeTimer !== null) window.clearTimeout(activeTimer);
  const ms = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? HIGHLIGHT_REDUCED_MS : HIGHLIGHT_MS;
  activeTimer = window.setTimeout(() => {
    activeTimer = null;
    if (activeId === id) {
      activeId = null;
      notify();
    }
  }, ms);
  notify();
}

export function peekCalendarHighlight(): PendingCalendarHighlight | null {
  return pending;
}

export function peekActiveHighlight(): string | null {
  return activeId;
}

export function subscribeCalendarHighlight(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePendingCalendarHighlight(): PendingCalendarHighlight | null {
  return useSyncExternalStore(subscribeCalendarHighlight, peekCalendarHighlight, () => null);
}

export const matchesHighlight = (entry: DayEntry, litId: string | null) =>
  litId !== null && (entry.own?.id === litId || entry.own?.seriesId === litId);

/** Consumes a pending one-shot highlight once the matching event is rendered, then clears it after the pulse ends. */
export function useCalendarHighlight(entries: readonly DayEntry[]): string | null {
  const target = usePendingCalendarHighlight();
  const litId = useSyncExternalStore(subscribeCalendarHighlight, peekActiveHighlight, () => null);

  useEffect(() => {
    if (!target) return;
    if (!entries.some((entry) => matchesHighlight(entry, target.id))) return;
    activateCalendarHighlight(target.id);
  }, [target, entries]);

  return litId;
}
