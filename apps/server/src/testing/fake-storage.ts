import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Shared by in-process restarts, allocated once per fake server process. */
export function createFakeStorage(runDir: string) {
  const storage = mkdtempSync(join(runDir, 'hub-e2e-state-'));
  publishFakeStorage(runDir, storage);
  return storage;
}

/** Tells the specs which folder the server that is answering keeps its state in. */
export function publishFakeStorage(runDir: string, storage: string) {
  writeFileSync(join(runDir, 'hub-e2e-storage'), storage);
}
