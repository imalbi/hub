import { useSyncExternalStore } from 'react';

const KEY = 'hub.token';
const GUEST_KEY = 'hub.guest';
const listeners = new Set<() => void>();

export const getToken = () => localStorage.getItem(KEY);

/** Stores the device token, or forgets it with `null`. Use `replaceToken` from `trpc.ts`, which also renews the socket. */
export function setToken(token: string | null, guest = false) {
  if (guest) localStorage.setItem(GUEST_KEY, '1');
  else localStorage.removeItem(GUEST_KEY);
  if (token === null) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, token);
  for (const listener of listeners) listener();
}

/** Told after `setToken` in this page. */
export const subscribeToken = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The stored device token, `null` when this browser is not paired. */
export const useToken = () => useSyncExternalStore(subscribeToken, getToken);

/** Someone else's phone: only `/ospite` is for it. Known here so no page has to ask the server before it chooses. */
export const useIsGuest = () => useSyncExternalStore(subscribeToken, () => localStorage.getItem(GUEST_KEY) === '1');
