import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import { persistQueryClientRestore, persistQueryClientSubscribe } from '@tanstack/react-query-persist-client';
import { useQueryClient, type Query, type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import { m } from '../paraglide/messages.js';
import { getToken, subscribeToken } from './auth.ts';
import { isKept, keyPrefixes, type Keeps } from './kept.ts';
import { lastSeen } from './last-seen.ts';
import { useNow } from './use-now.ts';

const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** The app renders without the copy if the database does not answer: WebKit has had `open` calls that never return. */
const RESTORE_WAIT_MS = 1500;
/** A fresh answer usually arrives first, and a note that only flashes says nothing. */
const NOTE_AFTER_MS = 1000;
const STORE = 'copy';
const KEY = 'queries';

/** IndexedDB, not localStorage: no 5 MiB cap, and writing does not stop the page. Every failure means "no copy". */
let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('hub-kept', 1);
    request.addEventListener('upgradeneeded', () => request.result.createObjectStore(STORE));
    request.addEventListener('success', () => resolve(request.result));
    request.addEventListener('error', () => reject(request.error ?? new Error('IndexedDB did not open')));
  });
  return database;
}

async function inStore(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest) {
  const db = await openDatabase();
  return new Promise<unknown>((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = operation(transaction.objectStore(STORE));
    transaction.addEventListener('complete', () => resolve(request.result));
    transaction.addEventListener('abort', () => reject(transaction.error ?? new Error('IndexedDB aborted')));
  });
}

const removeItem = () =>
  inStore('readwrite', (store) => store.delete(KEY)).then(
    () => undefined,
    () => undefined,
  );

const storage = {
  getItem: () =>
    inStore('readonly', (store) => store.get(KEY)).then(
      (value) => (typeof value === 'string' ? value : null),
      () => null,
    ),
  // A full storage drops the copy: better none than one that stopped following what the owner sees.
  setItem: (_key: string, value: string) =>
    inStore('readwrite', (store) => store.put(value, KEY)).then(() => undefined, removeItem),
  removeItem,
};

const copySchema = z.object({
  timestamp: z.number(),
  buster: z.string(),
  paired: z.boolean(),
  clientState: z.object({
    mutations: z.tuple([]),
    queries: z.array(
      z.object({
        queryKey: z.array(z.unknown()),
        queryHash: z.string(),
        state: z.looseObject({ data: z.unknown(), dataUpdatedAt: z.number() }),
      }),
    ),
  }),
});

/** When each query still showing its stored answer was first received. */
const restored = new Map<string, number>();
let restoredAt = 0;

/** The answer on screen is still the stored one: the server has not confirmed it since the app opened. */
export const isStillStored = ({ queryHash, state }: Pick<Query, 'queryHash'> & { state: { dataUpdatedAt: number } }) =>
  restored.get(queryHash) === state.dataUpdatedAt;

/** The app opened with a stored copy, which only a browser the server had let in can have. */
export const openedWithCopy = () => restored.size > 0;

/**
 * Opens the app with the last data seen: restores the listed queries (`lib/kept.ts`), then writes them as they
 * change. Resolves when the app can render. The copy holds no token, and goes when the token changes.
 */
export function keepOnDevice(queryClient: QueryClient, entries: Keeps): Promise<void> {
  const cache = queryClient.getQueryCache();
  // Kept in memory as long as on disk, or a page not opened for five minutes would drop out of the copy.
  for (const path of Object.keys(entries))
    for (const prefix of keyPrefixes(path)) queryClient.setQueryDefaults(prefix, { gcTime: MAX_AGE_MS });

  const persister = createAsyncStoragePersister({
    storage,
    serialize: (client) =>
      JSON.stringify({
        ...client,
        paired: getToken() !== null,
        clientState: {
          mutations: [],
          queries: client.clientState.queries
            // The write is throttled: what was removed since (a token change) must not reach the disk.
            .filter((query) => cache.get(query.queryHash))
            // Stored as a good answer to be asked again: a failed refresh must not cost the next opening its data.
            .map((query) => ({
              ...query,
              state: {
                ...query.state,
                status: 'success',
                error: null,
                errorUpdateCount: 0,
                errorUpdatedAt: 0,
                fetchFailureCount: 0,
                fetchFailureReason: null,
                fetchMeta: null,
                fetchStatus: 'idle',
                isInvalidated: true,
              },
            })),
        },
      }),
    deserialize: (text) => {
      const copy = copySchema.parse(JSON.parse(text));
      // Written paired and read unpaired, or the other way round: it is someone else's.
      if (copy.paired !== (getToken() !== null)) throw new Error('The stored copy belongs to another pairing');
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The library's own state, checked above where it matters.
      return copy as unknown as Parameters<typeof persister.persistClient>[0];
    },
  });

  const buster = String(import.meta.env.HUB_BUILD);
  let owner = getToken();
  function wipeOnNewToken() {
    if (getToken() === owner) return;
    owner = getToken();
    const predicate = (query: Query) => isKept(entries, query.queryKey, query.state.data);
    queryClient.removeQueries({ type: 'inactive', predicate });
    // Never removed while on screen: its page would hold a query the cache no longer knows, and nothing would refetch it.
    void queryClient.resetQueries({ type: 'active', predicate });
    void persister.removeClient();
  }
  subscribeToken(wipeOnNewToken);
  // Another tab paired or unpaired this browser.
  window.addEventListener('storage', wipeOnNewToken);

  const restore = persistQueryClientRestore({ queryClient, persister, buster, maxAge: MAX_AGE_MS })
    // A copy that cannot be read is already removed by the library.
    .catch(() => {})
    .then(() => {
      for (const query of cache.getAll())
        if (query.state.data !== undefined && query.state.isInvalidated)
          restored.set(query.queryHash, query.state.dataUpdatedAt);
      restoredAt = Date.now();
      persistQueryClientSubscribe({
        queryClient,
        persister,
        buster,
        dehydrateOptions: {
          shouldDehydrateMutation: () => false,
          shouldDehydrateQuery: ({ queryKey, state }) =>
            state.data !== undefined &&
            Date.now() - state.dataUpdatedAt < MAX_AGE_MS &&
            isKept(entries, queryKey, state.data),
        },
      });
    });
  return Promise.race([restore, new Promise<void>((resolve) => setTimeout(resolve, RESTORE_WAIT_MS))]);
}

/** The note to show while something on screen is still the stored answer, `null` otherwise. */
export function useKeptNote() {
  const cache = useQueryClient().getQueryCache();
  const since = useSyncExternalStore(
    (onChange) => cache.subscribe(onChange),
    () => {
      let oldest: number | null = null;
      for (const [hash, at] of restored) {
        const query = cache.get(hash);
        if (query && query.state.dataUpdatedAt === at && query.getObserversCount() > 0 && (!oldest || at < oldest))
          oldest = at;
      }
      return oldest;
    },
  );
  const now = useNow(since === null ? null : 'clock');
  return since === null || now - restoredAt < NOTE_AFTER_MS ? null : m.kept_data({ age: lastSeen(since, now) });
}
