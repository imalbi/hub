import { useDraft, type DraftStore } from '../../lib/drafts.ts';

/** The owner's edits to a form, each with what was saved when it was made. */
export type Kept<T> = { base: Partial<T>; value: Partial<T> };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The saved fields with the owner's edits on top. A field whose saved value changed since its edit shows the saved one:
 * a waiting edit never overwrites a change it did not see, and a freshly tapped day wins over a drafted one.
 */
export function overlay<T extends object>(saved: T, kept: Kept<T> | undefined): T {
  const shown = { ...saved };
  for (const key in kept?.value) {
    if (same(saved[key], kept.base[key])) Object.assign(shown, { [key]: kept.value[key] });
  }
  return shown;
}

export function useFieldDraft<T extends object>(store: DraftStore<Kept<T>>, key: string, saved: T) {
  const draft = useDraft<Kept<T>>(store, key, { base: {}, value: {} });
  return {
    fields: overlay(saved, draft.value),
    change(changes: Partial<T>) {
      // Read from the store: one handler may change several fields before the next render.
      const kept = store.get(key);
      const base = { ...kept?.base };
      for (const name in changes) Object.assign(base, { [name]: saved[name] });
      store.set(key, { base, value: { ...kept?.value, ...changes } });
    },
    clear: draft.clear,
  };
}

/** A new record whose name the owner typed and then emptied is given up. */
export function dropEmptied<T extends object>(store: DraftStore<Kept<T>>, key: string, names: (keyof T)[]) {
  const value = store.get(key)?.value;
  if (!value) return;
  const typed = names.filter((name) => name in value);
  if (typed.length && typed.every((name) => !String(value[name]).trim())) store.clear(key);
}
