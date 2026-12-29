import { useSyncExternalStore } from 'react';
import { getCurrentRecord, type CurrentRecord } from '../../lib/current-record.ts';

type State = {
  capturing: boolean;
  day?: 'today' | 'tomorrow';
  forDay?: string;
  about?: CurrentRecord | null;
  text?: string;
};

// Capture opens from the shortcut and the widget: one small store, outside React.
let state: State = { capturing: false };
const listeners = new Set<() => void>();

function set(next: State) {
  state = next;
  for (const listener of listeners) listener();
}

/** `day` preselects the day (Oggi's Aggiungi under Domani); `text` prefills a quote without touching the manual draft. */
export const openCapture = (day?: 'today' | 'tomorrow', about = getCurrentRecord(), forDay?: string, text?: string) =>
  set({ ...state, capturing: true, day, about, forDay, text });
export const closeCapture = () => set({ ...state, capturing: false });

export function useNotesUi() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}
