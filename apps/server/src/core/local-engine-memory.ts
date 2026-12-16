import { EventEmitter, on } from 'node:events';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';

/** Process GTT threshold above which the local engine is treated as spilled to system RAM. */
export const SPILL_THRESHOLD_MIB = 256;
/** Minimum interval between GTT reads while the local engine is actively serving requests. */
export const SPILL_CHECK_INTERVAL_MS = 60_000;
/** Default loopback port of the local OpenAI-compatible engine. */
export const LOCAL_ENGINE_PORT = 8080;

export type LocalEngineMemoryReading = {
  processGttMib: number | null;
  cardGttMib: number | null;
};

export type LocalEngineMemoryState = {
  spilled: boolean;
  processGttMib: number | null;
  cardGttMib: number | null;
};

export type LocalEngineMemoryReader = () => Promise<LocalEngineMemoryReading | null>;

export type LocalEngineMemorySource = {
  read: () => LocalEngineMemoryState;
  subscribe: (signal?: AbortSignal) => AsyncIterable<LocalEngineMemoryState>;
};

export type LocalEngineMemoryGuard = LocalEngineMemorySource & {
  noteUsed: () => Promise<void>;
};

export const idleLocalEngineMemoryState: LocalEngineMemoryState = {
  spilled: false,
  processGttMib: null,
  cardGttMib: null,
};

const FDINFO_CLIENT_RE = /^drm-client-id:\s*(\S+)/m;
const FDINFO_GTT_RE = /^drm-memory-gtt:\s*(\d+)\s*(KiB|MiB)\b/m;
const CARD_GTT_RE = /^\s*(\d+)\s*$/;

/** Parses `drm-client-id` and `drm-memory-gtt` from a `/proc/<pid>/fdinfo/*` file, returning KiB. */
export function parseFdinfoGttKib(content: string): { clientId: string | null; kib: number } | null {
  const match = FDINFO_GTT_RE.exec(content);
  if (!match) return null;
  const value = Number.parseInt(match[1], 10);
  if (!Number.isFinite(value)) return null;
  const kib = match[2] === 'MiB' ? value * 1024 : value;
  const clientMatch = FDINFO_CLIENT_RE.exec(content);
  return { clientId: clientMatch?.[1] ?? null, kib };
}

/** Sums `drm-memory-gtt` across fdinfo snapshots, deduplicating shared `drm-client-id` handles. */
export function sumFdinfoGttMib(fdinfoContents: readonly string[]): number | null {
  const byClient = new Map<string, number>();
  let anonymousCount = 0;
  let found = false;
  for (const content of fdinfoContents) {
    const parsed = parseFdinfoGttKib(content);
    if (!parsed) continue;
    found = true;
    const key = parsed.clientId ?? `anon:${anonymousCount++}`;
    const prev = byClient.get(key) ?? 0;
    if (parsed.kib > prev) byClient.set(key, parsed.kib);
  }
  if (!found) return null;
  let totalKib = 0;
  for (const kib of byClient.values()) totalKib += kib;
  return Math.round(totalKib / 1024);
}

/** Parses `/sys/class/drm/card* /device/mem_info_gtt_used` byte counts. */
export function parseCardGttBytes(content: string): number | null {
  const match = CARD_GTT_RE.exec(content);
  if (!match) return null;
  const bytes = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** Extracts listening socket inode strings for `port` from `/proc/net/tcp{,6}` contents. */
export function parseListeningInodes(procNetTcp: string, port: number): Set<string> {
  const inodes = new Set<string>();
  const lines = procNetTcp.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    const localAddr = cols[1];
    const state = cols[3];
    const inode = cols[9];
    if (!localAddr || state !== '0A' || !inode || inode === '0') continue;
    const colon = localAddr.lastIndexOf(':');
    if (colon === -1) continue;
    const parsedPort = Number.parseInt(localAddr.slice(colon + 1), 16);
    if (parsedPort === port) inodes.add(inode);
  }
  return inodes;
}

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

async function findListeningPids(inodes: ReadonlySet<string>): Promise<string[]> {
  if (inodes.size === 0) return [];
  const targets = new Set([...inodes].map((inode) => `socket:[${inode}]`));
  let entries: string[];
  try {
    entries = await readdir('/proc');
  } catch {
    return [];
  }
  const pids: string[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let fds: string[];
    try {
      fds = await readdir(join('/proc', entry, 'fd'));
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const link = await readlink(join('/proc', entry, 'fd', fd));
        if (targets.has(link)) {
          pids.push(entry);
          break;
        }
      } catch {
        continue;
      }
    }
  }
  return pids;
}

async function readCardGttMib(): Promise<number | null> {
  let cards: string[];
  try {
    cards = await readdir('/sys/class/drm');
  } catch {
    return null;
  }
  let totalBytes = 0;
  let found = false;
  for (const card of cards) {
    if (!/^card\d+$/.test(card)) continue;
    const raw = await readOptionalText(join('/sys/class/drm', card, 'device', 'mem_info_gtt_used'));
    if (!raw) continue;
    const bytes = parseCardGttBytes(raw);
    if (bytes === null) continue;
    found = true;
    totalBytes += bytes;
  }
  return found ? Math.round(totalBytes / (1024 * 1024)) : null;
}

/** Reads local engine process GTT and total DRM card GTT on Linux (`/proc` and `/sys`). */
export async function readRealLocalEngineMemory(port = LOCAL_ENGINE_PORT): Promise<LocalEngineMemoryReading | null> {
  const [tcp4, tcp6, cardGttMib] = await Promise.all([
    readOptionalText('/proc/net/tcp'),
    readOptionalText('/proc/net/tcp6'),
    readCardGttMib(),
  ]);
  const inodes = new Set<string>();
  if (tcp4) for (const inode of parseListeningInodes(tcp4, port)) inodes.add(inode);
  if (tcp6) for (const inode of parseListeningInodes(tcp6, port)) inodes.add(inode);

  const pids = await findListeningPids(inodes);
  const fdinfoContents: string[] = [];
  for (const pid of pids) {
    let names: string[];
    try {
      names = await readdir(join('/proc', pid, 'fdinfo'));
    } catch {
      continue;
    }
    const texts = await Promise.all(names.map((name) => readOptionalText(join('/proc', pid, 'fdinfo', name))));
    for (const text of texts) {
      if (text) fdinfoContents.push(text);
    }
  }
  const processGttMib = fdinfoContents.length > 0 ? sumFdinfoGttMib(fdinfoContents) : null;
  if (processGttMib === null && cardGttMib === null) return null;
  return { processGttMib, cardGttMib };
}

/**
 * Watches local engine GTT usage after active requests, throttled to once per minute.
 * Emits one warn log per spill episode above `SPILL_THRESHOLD_MIB` and pushes state updates.
 */
export function createLocalEngineMemoryGuard({
  read,
  log,
  now = Date.now,
}: {
  read: LocalEngineMemoryReader;
  log: { warn: (fields: Record<string, unknown>, msg: string) => void };
  now?: () => number;
}): LocalEngineMemoryGuard {
  const events = new EventEmitter();
  let state: LocalEngineMemoryState = idleLocalEngineMemoryState;
  let lastCheckedAt: number | null = null;
  let checking: Promise<void> | undefined;

  async function runCheck() {
    let reading: LocalEngineMemoryReading | null;
    try {
      reading = await read();
    } catch {
      return;
    }
    if (!reading) return;
    const spilled = reading.processGttMib !== null && reading.processGttMib > SPILL_THRESHOLD_MIB;
    const next: LocalEngineMemoryState = {
      spilled,
      processGttMib: reading.processGttMib,
      cardGttMib: reading.cardGttMib,
    };
    if (!state.spilled && next.spilled) {
      log.warn(
        { processGttMib: next.processGttMib, cardGttMib: next.cardGttMib, thresholdMib: SPILL_THRESHOLD_MIB },
        'local engine spilled to system RAM',
      );
    }
    if (
      next.spilled !== state.spilled ||
      next.processGttMib !== state.processGttMib ||
      next.cardGttMib !== state.cardGttMib
    ) {
      state = next;
      events.emit('change', state);
    }
  }

  async function noteUsed() {
    if (checking) {
      await checking;
      return;
    }
    const current = now();
    if (lastCheckedAt !== null && current - lastCheckedAt < SPILL_CHECK_INTERVAL_MS) return;
    lastCheckedAt = current;
    checking = runCheck().finally(() => {
      checking = undefined;
    });
    await checking;
  }

  async function* subscribe(signal?: AbortSignal): AsyncGenerator<LocalEngineMemoryState, void> {
    const changes = on(events, 'change', { signal });
    yield state;
    try {
      for await (const [value] of changes) yield value;
    } catch (error) {
      // AbortError is normal subscription teardown.
      if (error instanceof Error && error.name === 'AbortError') return;
      throw error;
    }
  }

  return {
    read: () => state,
    subscribe,
    noteUsed,
  };
}
