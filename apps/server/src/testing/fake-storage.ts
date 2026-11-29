import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Shared by in-process restarts, allocated once per fake server process. */
export function createFakeStorage(runDir: string) {
  const storage = mkdtempSync(join(runDir, 'hub-e2e-state-'));
  writeFileSync(join(runDir, 'hub-e2e-storage'), storage);
  return storage;
}
