import type { Db } from '../db/index.ts';

const listeners = new WeakMap<Db, Set<() => void>>();

/** Hears every successful calendar or notes mutation on this database, whoever made it (page, agent, assistant). */
export function onDataChange(db: Db, listener: () => void) {
  const set = listeners.get(db) ?? new Set<() => void>();
  set.add(listener);
  listeners.set(db, set);
  return () => {
    set.delete(listener);
  };
}

export function notifyDataChange(db: Db) {
  for (const listener of listeners.get(db) ?? []) listener();
}
