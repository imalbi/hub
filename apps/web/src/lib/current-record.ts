import { useSyncExternalStore } from 'react';

export type { RecordAbout as CurrentRecord } from '../../../server/src/core/record-ref.ts';
import type { RecordAbout as CurrentRecord } from '../../../server/src/core/record-ref.ts';
let current: CurrentRecord | null = null;
const listeners = new Set<() => void>();

export function setCurrentRecord(record: CurrentRecord | null) {
  current = record;
  for (const listener of listeners) listener();
}

export function getCurrentRecord() {
  return current;
}

export function useCurrentRecord() {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, getCurrentRecord);
}
