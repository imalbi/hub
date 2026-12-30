export type JobOutputLine = { id: number; at: number; stream: 'stdout' | 'stderr'; message: string };

/**
 * Tracks seen job output lines across reconnect reads so every line is pushed once, in id order,
 * without losing live lines that arrive while a snapshot read is in flight or when a read fails.
 */
export function createOutputBuffer(push: (lines: JobOutputLine[]) => void) {
  const seen = new Set<number>();
  let pending: JobOutputLine[] = [];
  let reading = false;
  let stopped = false;
  let readSeq = 0;

  function flush(candidates: readonly JobOutputLine[]) {
    const byId = new Map<number, JobOutputLine>();
    for (const line of candidates) {
      if (!seen.has(line.id) && !byId.has(line.id)) byId.set(line.id, line);
    }
    if (byId.size === 0) return;
    const fresh = [...byId.values()].toSorted((a, b) => a.id - b.id);
    for (const line of fresh) seen.add(line.id);
    push(fresh);
  }

  return {
    startRead(read: () => Promise<JobOutputLine[]>) {
      if (stopped) return;
      reading = true;
      const seq = ++readSeq;
      void read()
        .then((lines) => {
          if (stopped || seq !== readSeq) return;
          const queued = pending;
          pending = [];
          reading = false;
          flush([...lines, ...queued]);
        })
        .catch(() => {
          if (stopped || seq !== readSeq) return;
          const queued = pending;
          pending = [];
          reading = false;
          flush(queued);
        });
    },
    receive(line: JobOutputLine) {
      if (stopped) return;
      if (reading) pending.push(line);
      else flush([line]);
    },
    stop() {
      stopped = true;
    },
  };
}
