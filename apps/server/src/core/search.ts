import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.ts';
import { onDataChange } from './data-changes.ts';
import type { ModuleSearchSource, SearchRow } from './module.ts';

export type SearchInput = {
  query: string;
  from?: string | undefined;
  to?: string | undefined;
  limit: number;
  /** Latest day first, for "the last time"; otherwise the best match first. */
  newest?: boolean | undefined;
};

export type SearchResultRow = {
  module: string;
  id: string;
  title: string;
  excerpt: string;
  day: string | null;
  href: string;
};

export type SearchResult = {
  total: number;
  rows: SearchResultRow[];
  /** Some module is still being read: what is missing here may exist. */
  incomplete: boolean;
};

const searchMeta = sqliteTable('search_meta', {
  module: text('module').primaryKey(),
  version: text('version'),
  indexedAt: integer('indexed_at').notNull(),
});

// The first reading of a folder of PDFs takes minutes: it goes on while searches answer with what is there.
const DEFAULT_READ_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_WAIT_MS = 1_500;
const MAX_TOKENS = 24;

/** Derives the rebuildable FTS5 index path next to the core database (kept out of backups). */
export function searchDbPath(coreDbPath: string): string {
  return coreDbPath === ':memory:' ? ':memory:' : join(dirname(coreDbPath), 'search.db');
}

/** Converts untrusted user text into quoted literal FTS5 tokens with prefix matching on the last word. */
export function buildFtsQuery(raw: string): string | null {
  const tokens = (raw.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, MAX_TOKENS);
  if (tokens.length === 0) return null;
  return tokens.map((token, idx) => (idx === tokens.length - 1 ? `"${token}"*` : `"${token}"`)).join(' ');
}

function withTimeout<T>(factory: () => T | Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Search source timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    Promise.resolve()
      .then(factory)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseRow(row: unknown): SearchResultRow | null {
  if (!isRecord(row)) return null;
  if (
    typeof row.module !== 'string' ||
    typeof row.id !== 'string' ||
    typeof row.title !== 'string' ||
    typeof row.excerpt !== 'string' ||
    (row.day !== null && typeof row.day !== 'string') ||
    typeof row.href !== 'string'
  ) {
    return null;
  }
  return {
    module: row.module,
    id: row.id,
    title: row.title,
    excerpt: row.excerpt,
    day: row.day,
    href: row.href,
  };
}

function isValidSourceRow(row: SearchRow): boolean {
  return (
    typeof row.id === 'string' &&
    typeof row.title === 'string' &&
    typeof row.text === 'string' &&
    typeof row.href === 'string' &&
    (row.day === undefined || row.day === null || typeof row.day === 'string')
  );
}

export type SearchIndex = ReturnType<typeof createSearchIndex>;

export function createSearchIndex({
  dbPath,
  coreDb,
  log,
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
  waitMs = DEFAULT_WAIT_MS,
}: {
  dbPath: string;
  coreDb: Db;
  log: FastifyBaseLogger;
  readTimeoutMs?: number;
  waitMs?: number;
}) {
  const indexPath = searchDbPath(dbPath);
  if (indexPath !== ':memory:') mkdirSync(dirname(indexPath), { recursive: true });
  const client = new DatabaseSync(indexPath);
  client.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  client.exec(`
    CREATE TABLE IF NOT EXISTS search_meta (
      module TEXT PRIMARY KEY,
      version TEXT,
      indexed_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
      module UNINDEXED,
      row_id UNINDEXED,
      title,
      body,
      day UNINDEXED,
      href UNINDEXED,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);
  const metaDb = drizzle({ client });
  const deleteModuleStmt = client.prepare('DELETE FROM search_fts WHERE module = ?');
  const insertRowStmt = client.prepare(
    'INSERT INTO search_fts (module, row_id, title, body, day, href) VALUES (?, ?, ?, ?, ?, ?)',
  );

  const sources = new Map<string, ModuleSearchSource>();
  const unread = new Set<string>();
  const changed = new Set<string>();
  const refreshing = new Map<string, Promise<void>>();
  const stopListening = onDataChange(coreDb, (path) => {
    const mod = path.split('.')[0];
    if (mod && sources.has(mod)) changed.add(mod);
  });

  let closed = false;

  function register(name: string, source: ModuleSearchSource) {
    sources.set(name, source);
    unread.add(name);
  }

  async function refreshOne(name: string, source: ModuleSearchSource) {
    const current = metaDb.select().from(searchMeta).where(eq(searchMeta.module, name)).get();
    let nextVersion: string | null = null;
    // Taken before reading: a change that lands meanwhile is read at the next search.
    const wasChanged = changed.delete(name);
    const wasUnread = unread.delete(name);
    try {
      if (source.version) {
        const rawVersion = await withTimeout(source.version, readTimeoutMs);
        nextVersion = String(rawVersion);
        // A version may miss an edit (same length, no date); a mutation of the module never does.
        if (current && current.version === nextVersion && !wasChanged) return;
      } else if (current && !wasChanged && !wasUnread) {
        return;
      }
      const rows = await withTimeout(source.rows, readTimeoutMs);
      if (closed) return;
      client.exec('BEGIN');
      try {
        deleteModuleStmt.run(name);
        for (const row of rows) {
          if (!isValidSourceRow(row)) continue;
          insertRowStmt.run(name, row.id, row.title, row.text, row.day ?? null, row.href);
        }
        metaDb
          .insert(searchMeta)
          .values({ module: name, version: nextVersion, indexedAt: Date.now() })
          .onConflictDoUpdate({
            target: searchMeta.module,
            set: { version: nextVersion, indexedAt: Date.now() },
          })
          .run();
        client.exec('COMMIT');
      } catch (error) {
        client.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      if (wasChanged) changed.add(name);
      if (wasUnread) unread.add(name);
      if (closed) return;
      log.warn(
        { module: name, err: error instanceof Error ? error.message : 'unknown' },
        'Search index refresh failed',
      );
    }
  }

  /** One reading per module at a time; a slow module never holds the others. */
  function refresh(name: string, source: ModuleSearchSource) {
    let running = refreshing.get(name);
    if (!running) {
      running = refreshOne(name, source).finally(() => refreshing.delete(name));
      refreshing.set(name, running);
    }
    return running;
  }

  /** What a removed or disabled module left behind; its rows are never shown, this takes them off the disk. */
  function forgetMissing() {
    for (const { module } of metaDb.select({ module: searchMeta.module }).from(searchMeta).all()) {
      if (sources.has(module)) continue;
      deleteModuleStmt.run(module);
      metaDb.delete(searchMeta).where(eq(searchMeta.module, module)).run();
    }
  }

  async function search(input: SearchInput, allowModule?: (name: string) => boolean): Promise<SearchResult> {
    const ftsQuery = buildFtsQuery(input.query);
    if (!ftsQuery) return { total: 0, rows: [], incomplete: false };
    const readable = [...sources].filter(([name]) => !allowModule || allowModule(name));
    const allowed = readable.map(([name]) => name);
    if (closed || allowed.length === 0) return { total: 0, rows: [], incomplete: false };

    forgetMissing();
    const reading = Promise.all(readable.map(([name, source]) => refresh(name, source)));
    let timer: NodeJS.Timeout | undefined;
    const incomplete = await Promise.race([
      reading.then(() => allowed.some((name) => unread.has(name) || changed.has(name))),
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), waitMs);
      }),
    ]);
    clearTimeout(timer);
    if (closed) return { total: 0, rows: [], incomplete };

    const placeholders = allowed.map(() => '?').join(', ');
    const where: string[] = ['search_fts MATCH ?', `module IN (${placeholders})`];
    const params: (string | number)[] = [ftsQuery, ...allowed];
    if (input.from) {
      where.push('day IS NOT NULL AND day >= ?');
      params.push(input.from);
    }
    if (input.to) {
      where.push('day IS NOT NULL AND day <= ?');
      params.push(input.to);
    }
    const whereSql = where.join(' AND ');

    const countRow = client.prepare(`SELECT COUNT(*) AS total FROM search_fts WHERE ${whereSql}`).get(...params);
    const total = isRecord(countRow) && typeof countRow.total === 'number' ? countRow.total : 0;
    if (total === 0) return { total: 0, rows: [], incomplete };

    const rowsRaw = client
      .prepare(
        `SELECT module, row_id AS id, title, snippet(search_fts, -1, '', '', '...', 24) AS excerpt, day, href
         FROM search_fts
         WHERE ${whereSql}
         ORDER BY ${input.newest ? "COALESCE(day, '') DESC," : ''}
                  bm25(search_fts, 0.0, 0.0, 4.0, 1.0, 0.0, 0.0) ASC,
                  COALESCE(day, '') DESC,
                  module ASC,
                  row_id ASC
         LIMIT ?`,
      )
      .all(...params, input.limit);

    const rows: SearchResultRow[] = [];
    for (const raw of rowsRaw) {
      const parsed = parseRow(raw);
      if (parsed) rows.push(parsed);
    }
    return { total, rows, incomplete };
  }

  function close() {
    if (closed) return;
    closed = true;
    stopListening();
    client.close();
  }

  return {
    register,
    search,
    close,
  };
}
