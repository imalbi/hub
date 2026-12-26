import { useSyncExternalStore } from 'react';

/** What the owner typed and has not saved, by key. In memory only: it goes with the page, never to a disk. */
export function createDraftStore<T>() {
  const kept = new Map<string, T>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    get: (key: string) => kept.get(key),
    set(key: string, value: T) {
      kept.set(key, value);
      changed();
    },
    clear(key: string) {
      if (kept.delete(key)) changed();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type DraftStore<T> = ReturnType<typeof createDraftStore<T>>;

/**
 * A form's value that survives Esc, a drag down, Back and another page. `saved` is what the form shows with no draft.
 * Call `clear` when it is saved and when the owner presses Annulla, never on a plain close.
 */
export function useDraft<T>(store: DraftStore<T>, key: string, saved: T) {
  const draft = useSyncExternalStore(store.subscribe, () => store.get(key));
  return {
    value: draft ?? saved,
    dirty: draft !== undefined,
    set: (next: T) => store.set(key, next),
    clear: () => store.clear(key),
  };
}
