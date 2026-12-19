import type { Db } from '../db/index.ts';

type Listener = (path: string) => void;
const listeners = new WeakMap<Db, Set<Listener>>();

/** Hears every successful mutation on this database with its procedure path, whoever made it (page, agent, assistant). */
export function onDataChange(db: Db, listener: Listener) {
  const set = listeners.get(db) ?? new Set<Listener>();
  set.add(listener);
  listeners.set(db, set);
  return () => {
    set.delete(listener);
  };
}

export function notifyDataChange(db: Db, path: string) {
  for (const listener of listeners.get(db) ?? []) listener(path);
}
