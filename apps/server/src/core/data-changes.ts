import type { Db } from '../db/index.ts';

type Listener = (path: string, page: string | undefined) => void;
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

/** `page` is the web page whose own request wrote, when it reads the change again by itself. */
export function notifyDataChange(db: Db, path: string, page?: string) {
  for (const listener of listeners.get(db) ?? []) listener(path, page);
}
