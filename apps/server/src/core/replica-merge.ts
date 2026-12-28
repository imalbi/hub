import { copyFileSync, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export type MergeRule = {
  ignore?: boolean;
  serverWins?: boolean;
  skipColumns?: readonly string[];
  renumber?: boolean;
};

export type MergeRules = Readonly<Record<string, Readonly<Record<string, MergeRule>>>>;

export type MergeClash = {
  file: string;
  table: string | null;
  reason: string;
};

export type MergeResult = { ok: true; rows: number } | { ok: false; clashes: MergeClash[] };

/** Core service rules from plan 297 decision 9. Everything not listed is owner data. */
export const coreMergeRules: Readonly<Record<string, MergeRule>> = {
  theme_choice: { ignore: true },
  jobs: { serverWins: true },
  job_schedules: { skipColumns: ['last_run_at', 'last_outcome', 'last_message'] },
  devices: { skipColumns: ['last_seen_at', 'last_seen_ip'] },
  agent_results: { renumber: true },
  agent_calls: { renumber: true },
  pomodoro_sessions: { renumber: true },
};

type SqlRow = Record<string, SQLInputValue>;

type KeyedOps = {
  kind: 'keyed';
  table: string;
  allCols: string[];
  pkCols: string[];
  dataCols: string[];
  deletes: SqlRow[];
  updates: SqlRow[];
  inserts: SqlRow[];
  renumbers: SqlRow[];
};

type UnkeyedOps = {
  kind: 'unkeyed';
  table: string;
  allCols: string[];
  changes: { row: SqlRow; delta: number }[];
};

type TableOps = KeyedOps | UnkeyedOps;

type DbPlan = {
  file: string;
  tables: TableOps[];
  rowCount: number;
};

const quote = (id: string) => `"${id.replaceAll('"', '""')}"`;

const eqJoin = (left: string, right: string, cols: readonly string[]) =>
  cols.map((col) => `${left}.${quote(col)} IS ${right}.${quote(col)}`).join(' AND ');

const anyDiff = (left: string, right: string, cols: readonly string[]) =>
  cols.map((col) => `${left}.${quote(col)} IS NOT ${right}.${quote(col)}`).join(' OR ');

function listDatabases(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.db'))
    .map((name) => name.replaceAll('\\', '/'))
    .filter((name) => {
      try {
        return lstatSync(join(dir, name)).isFile();
      } catch {
        return false;
      }
    })
    .toSorted();
}

function readSchema(db: DatabaseSync, alias: string): string {
  const rows = db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM ${alias}.sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    )
    .all();
  return JSON.stringify(rows);
}

function listTables(db: DatabaseSync, alias: string): string[] {
  return db
    .prepare(`SELECT name FROM ${alias}.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((row) => String(row.name));
}

function readColumns(db: DatabaseSync, alias: string, table: string): { allCols: string[]; pkCols: string[] } {
  const rows = db.prepare(`PRAGMA ${alias}.table_info(${quote(table)})`).all();
  const allCols = rows.map((row) => String(row.name));
  const pkCols = rows
    .filter((row) => Number(row.pk) > 0)
    .toSorted((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => String(row.name));
  return { allCols, pkCols };
}

const SRV_PRESENT = 'hub_merge_srv_present';
const SAME = 'hub_merge_same';
const SRV_UNCHANGED = 'hub_merge_srv_unchanged';
const COUNT_COL = 'hub_merge_n';
const COUNT_BASE = 'hub_merge_bn';
const COUNT_PC = 'hub_merge_pn';
const COUNT_SRV = 'hub_merge_sn';

function planKeyedTable(
  db: DatabaseSync,
  file: string,
  table: string,
  allCols: string[],
  pkCols: string[],
  rule: MergeRule,
  clashes: MergeClash[],
): KeyedOps | null {
  const skipSet = new Set(rule.skipColumns ?? []);
  const dataCols = allCols.filter((col) => !pkCols.includes(col) && !skipSet.has(col));
  const compareCols = allCols.filter((col) => !skipSet.has(col));
  const t = quote(table);
  const allList = allCols.map(quote).join(', ');
  const srvPresent = `(SELECT 1 AS ${SRV_PRESENT}, ${allList} FROM srv.${t}) AS s`;

  const inserts: SqlRow[] = [];
  const renumbers: SqlRow[] = [];
  const deletes: SqlRow[] = [];
  const updates: SqlRow[] = [];
  let clashed = false;

  const clash = () => {
    clashed = true;
    clashes.push({ file, table, reason: 'row changed on both sides' });
  };

  // 1. Rows added on PC (in pc, absent from base).
  const pcAdded = db
    .prepare(
      `SELECT p.*, s.${SRV_PRESENT} AS ${SRV_PRESENT},
              CASE WHEN s.${SRV_PRESENT} IS NOT NULL AND (${eqJoin('p', 's', compareCols)}) THEN 1 ELSE 0 END AS ${SAME}
       FROM pc.${t} AS p
       LEFT JOIN ${srvPresent} ON ${eqJoin('p', 's', pkCols)}
       WHERE NOT EXISTS (SELECT 1 FROM base.${t} AS b WHERE ${eqJoin('b', 'p', pkCols)})`,
    )
    .all();
  const restCols = compareCols.filter((col) => !pkCols.includes(col));
  const alreadyRenumbered = rule.renumber
    ? db.prepare(
        `SELECT 1 FROM srv.${t} AS s WHERE ${restCols.map((col) => `s.${quote(col)} IS ?`).join(' AND ')}
         AND NOT EXISTS (SELECT 1 FROM base.${t} AS b WHERE ${eqJoin('b', 's', pkCols)})`,
      )
    : undefined;
  for (const row of pcAdded) {
    const present = Number(row[SRV_PRESENT]) === 1;
    const same = Number(row[SAME]) === 1;
    if (!present) {
      inserts.push(row);
    } else if (same) {
      continue;
    } else if (rule.renumber && pkCols.length === 1) {
      // An earlier push may have landed with its answer lost: the server then holds this row under another id.
      // shortcut: two PC rows equal but for the id match one server row; count them if such rows ever matter.
      if (!alreadyRenumbered?.get(...restCols.map((col) => row[col] ?? null))) renumbers.push(row);
    } else if (rule.serverWins) {
      continue;
    } else {
      clash();
    }
  }

  // 2. Rows deleted on PC (in base, absent from pc).
  const pcDeleted = db
    .prepare(
      `SELECT ${pkCols.map((col) => `b.${quote(col)} AS ${quote(col)}`).join(', ')},
              s.${SRV_PRESENT} AS ${SRV_PRESENT},
              CASE WHEN s.${SRV_PRESENT} IS NOT NULL AND (${eqJoin('b', 's', compareCols)}) THEN 1 ELSE 0 END AS ${SRV_UNCHANGED}
       FROM base.${t} AS b
       LEFT JOIN ${srvPresent} ON ${eqJoin('b', 's', pkCols)}
       WHERE NOT EXISTS (SELECT 1 FROM pc.${t} AS p WHERE ${eqJoin('b', 'p', pkCols)})`,
    )
    .all();
  for (const row of pcDeleted) {
    const present = Number(row[SRV_PRESENT]) === 1;
    const serverUnchanged = Number(row[SRV_UNCHANGED]) === 1;
    if (!present) {
      continue;
    } else if (serverUnchanged) {
      deletes.push(row);
    } else if (rule.serverWins) {
      continue;
    } else {
      clash();
    }
  }

  // 3. Rows updated on PC (in both base and pc, non-skipped non-PK column changed).
  if (dataCols.length > 0) {
    const pcUpdated = db
      .prepare(
        `SELECT ${allCols.map((col) => `p.${quote(col)} AS ${quote(col)}`).join(', ')},
                s.${SRV_PRESENT} AS ${SRV_PRESENT},
                CASE WHEN s.${SRV_PRESENT} IS NOT NULL AND (${eqJoin('p', 's', compareCols)}) THEN 1 ELSE 0 END AS ${SAME},
                CASE WHEN s.${SRV_PRESENT} IS NOT NULL AND (${eqJoin('b', 's', compareCols)}) THEN 1 ELSE 0 END AS ${SRV_UNCHANGED}
         FROM base.${t} AS b
         JOIN pc.${t} AS p ON ${eqJoin('b', 'p', pkCols)}
         LEFT JOIN ${srvPresent} ON ${eqJoin('p', 's', pkCols)}
         WHERE ${anyDiff('b', 'p', dataCols)}`,
      )
      .all();
    for (const row of pcUpdated) {
      const present = Number(row[SRV_PRESENT]) === 1;
      const same = Number(row[SAME]) === 1;
      const serverUnchanged = Number(row[SRV_UNCHANGED]) === 1;
      if (present && same) {
        continue;
      } else if (present && serverUnchanged) {
        updates.push(row);
      } else if (rule.serverWins) {
        continue;
      } else {
        clash();
      }
    }
  }

  if (clashed) return null;
  if (deletes.length === 0 && updates.length === 0 && inserts.length === 0 && renumbers.length === 0) return null;
  return { kind: 'keyed', table, allCols, pkCols, dataCols, deletes, updates, inserts, renumbers };
}

function planUnkeyedTable(
  db: DatabaseSync,
  file: string,
  table: string,
  allCols: string[],
  rule: MergeRule,
  clashes: MergeClash[],
): UnkeyedOps | null {
  const skipSet = new Set(rule.skipColumns ?? []);
  const compareCols = allCols.filter((col) => !skipSet.has(col));
  if (compareCols.length === 0) return null;
  const t = quote(table);
  const colList = compareCols.map(quote).join(', ');
  const rows = db
    .prepare(
      `WITH
         b AS (SELECT ${colList}, COUNT(*) AS ${COUNT_COL} FROM base.${t} GROUP BY ${colList}),
         p AS (SELECT ${colList}, COUNT(*) AS ${COUNT_COL} FROM pc.${t} GROUP BY ${colList}),
         s AS (SELECT ${colList}, COUNT(*) AS ${COUNT_COL} FROM srv.${t} GROUP BY ${colList}),
         keys AS (SELECT ${colList} FROM b UNION SELECT ${colList} FROM p)
       SELECT ${compareCols.map((col) => `k.${quote(col)} AS ${quote(col)}`).join(', ')},
              COALESCE(b.${COUNT_COL}, 0) AS ${COUNT_BASE},
              COALESCE(p.${COUNT_COL}, 0) AS ${COUNT_PC},
              COALESCE(s.${COUNT_COL}, 0) AS ${COUNT_SRV}
       FROM keys AS k
       LEFT JOIN b ON ${eqJoin('k', 'b', compareCols)}
       LEFT JOIN p ON ${eqJoin('k', 'p', compareCols)}
       LEFT JOIN s ON ${eqJoin('k', 's', compareCols)}
       WHERE COALESCE(b.${COUNT_COL}, 0) != COALESCE(p.${COUNT_COL}, 0)`,
    )
    .all();

  const changes: { row: SqlRow; delta: number }[] = [];
  let clashed = false;
  for (const row of rows) {
    const bn = Number(row[COUNT_BASE]);
    const pn = Number(row[COUNT_PC]);
    const sn = Number(row[COUNT_SRV]);
    if (pn === sn) {
      continue;
    } else if (bn === sn) {
      changes.push({ row, delta: pn - bn });
    } else if (rule.serverWins) {
      continue;
    } else {
      clashed = true;
      clashes.push({ file, table, reason: 'row changed on both sides' });
    }
  }
  if (clashed || changes.length === 0) return null;
  return { kind: 'unkeyed', table, allCols: compareCols, changes };
}

function checkIntegrity(db: DatabaseSync, alias: string): boolean {
  const rows = db.prepare(`PRAGMA ${alias}.integrity_check`).all();
  return rows.length === 1 && rows[0]?.integrity_check === 'ok';
}

function planDatabase(
  baseDir: string,
  pcDir: string,
  serverDir: string,
  file: string,
  fileRules: Readonly<Record<string, MergeRule>>,
  clashes: MergeClash[],
): DbPlan | null {
  const beforeCount = clashes.length;
  const db = new DatabaseSync(':memory:', { readBigInts: true });
  try {
    db.exec('PRAGMA query_only = ON;');
    db.prepare('ATTACH DATABASE ? AS base').run(join(baseDir, file));
    db.prepare('ATTACH DATABASE ? AS pc').run(join(pcDir, file));
    db.prepare('ATTACH DATABASE ? AS srv').run(join(serverDir, file));

    if (!checkIntegrity(db, 'base') || !checkIntegrity(db, 'pc') || !checkIntegrity(db, 'srv')) {
      clashes.push({ file, table: null, reason: 'integrity check failed' });
      return null;
    }

    const baseSchema = readSchema(db, 'base');
    const pcSchema = readSchema(db, 'pc');
    const srvSchema = readSchema(db, 'srv');
    if (baseSchema !== pcSchema || baseSchema !== srvSchema) {
      clashes.push({ file, table: null, reason: 'schema mismatch' });
      return null;
    }

    const tables: TableOps[] = [];
    let rowCount = 0;
    for (const table of listTables(db, 'base')) {
      const rule = fileRules[table] ?? {};
      if (rule.ignore) continue;
      const { allCols, pkCols } = readColumns(db, 'base', table);
      if (allCols.length === 0) continue;

      const ops =
        pkCols.length > 0
          ? planKeyedTable(db, file, table, allCols, pkCols, rule, clashes)
          : planUnkeyedTable(db, file, table, allCols, rule, clashes);
      if (!ops) continue;
      tables.push(ops);
      if (ops.kind === 'keyed') {
        rowCount += ops.deletes.length + ops.updates.length + ops.inserts.length + ops.renumbers.length;
      } else {
        rowCount += ops.changes.reduce((sum, change) => sum + Math.abs(change.delta), 0);
      }
    }

    if (clashes.length > beforeCount) return null;
    return { file, tables, rowCount };
  } catch {
    clashes.push({ file, table: null, reason: 'database unreadable' });
    return null;
  } finally {
    db.close();
  }
}

function applyPlanToCopy(targetPath: string, plan: DbPlan, clashes: MergeClash[]): boolean {
  const db = new DatabaseSync(targetPath, { readBigInts: true });
  let currentTable: string | null = null;
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN IMMEDIATE;');
    for (const ops of plan.tables) {
      currentTable = ops.table;
      const t = quote(ops.table);
      if (ops.kind === 'keyed') {
        const pkWhere = ops.pkCols.map((col) => `${quote(col)} IS ?`).join(' AND ');
        if (ops.deletes.length > 0) {
          const stmt = db.prepare(`DELETE FROM ${t} WHERE ${pkWhere}`);
          for (const row of ops.deletes) stmt.run(...ops.pkCols.map((col) => row[col] ?? null));
        }
        if (ops.updates.length > 0) {
          const setClause = ops.dataCols.map((col) => `${quote(col)} = ?`).join(', ');
          const stmt = db.prepare(`UPDATE ${t} SET ${setClause} WHERE ${pkWhere}`);
          for (const row of ops.updates) {
            stmt.run(...ops.dataCols.map((col) => row[col] ?? null), ...ops.pkCols.map((col) => row[col] ?? null));
          }
        }
        // Explicit-id inserts run before renumbered ones so an assigned id never takes a row's explicit id.
        if (ops.inserts.length > 0) {
          const colList = ops.allCols.map(quote).join(', ');
          const placeholders = ops.allCols.map(() => '?').join(', ');
          const stmt = db.prepare(`INSERT INTO ${t} (${colList}) VALUES (${placeholders})`);
          for (const row of ops.inserts) stmt.run(...ops.allCols.map((col) => row[col] ?? null));
        }
        if (ops.renumbers.length > 0) {
          const nonPkCols = ops.allCols.filter((col) => !ops.pkCols.includes(col));
          const colList = nonPkCols.map(quote).join(', ');
          const placeholders = nonPkCols.map(() => '?').join(', ');
          const stmt = db.prepare(`INSERT INTO ${t} (${colList}) VALUES (${placeholders})`);
          for (const row of ops.renumbers) stmt.run(...nonPkCols.map((col) => row[col] ?? null));
        }
      } else {
        const colList = ops.allCols.map(quote).join(', ');
        const placeholders = ops.allCols.map(() => '?').join(', ');
        const matchWhere = ops.allCols.map((col) => `${quote(col)} IS ?`).join(' AND ');
        const insertStmt = db.prepare(`INSERT INTO ${t} (${colList}) VALUES (${placeholders})`);
        const deleteStmt = db.prepare(
          `DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE ${matchWhere} LIMIT ?)`,
        );
        for (const { row, delta } of ops.changes) {
          const values = ops.allCols.map((col) => row[col] ?? null);
          if (delta > 0) {
            for (let i = 0; i < delta; i += 1) insertStmt.run(...values);
          } else if (delta < 0) {
            deleteStmt.run(...values, Math.abs(delta));
          }
        }
      }
    }

    currentTable = null;
    const fkRows = db.prepare('PRAGMA foreign_key_check').all();
    if (fkRows.length > 0) {
      const seenTables = new Set<string>();
      for (const row of fkRows) {
        const table = typeof row.table === 'string' ? row.table : null;
        const key = table ?? '';
        if (seenTables.has(key)) continue;
        seenTables.add(key);
        clashes.push({ file: plan.file, table, reason: 'foreign key check failed' });
      }
      db.exec('ROLLBACK;');
      return false;
    }

    const integrityRows = db.prepare('PRAGMA integrity_check').all();
    if (integrityRows.length !== 1 || integrityRows[0]?.integrity_check !== 'ok') {
      clashes.push({ file: plan.file, table: null, reason: 'integrity check failed' });
      db.exec('ROLLBACK;');
      return false;
    }

    db.exec('COMMIT;');
    return true;
  } catch {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Connection may already have rolled back.
    }
    clashes.push({ file: plan.file, table: currentTable, reason: 'constraint failed' });
    return false;
  } finally {
    db.close();
  }
}

export function mergeFallbackWrites({
  baseDir,
  pcDir,
  serverDir,
  rules,
}: {
  baseDir: string;
  pcDir: string;
  serverDir: string;
  rules: MergeRules;
}): MergeResult {
  const baseFiles = new Set(listDatabases(baseDir));
  const pcFiles = new Set(listDatabases(pcDir));
  const serverFiles = new Set(listDatabases(serverDir));
  const allFiles = [...new Set([...baseFiles, ...pcFiles, ...serverFiles])].toSorted();
  const clashes: MergeClash[] = [];

  for (const file of allFiles) {
    if (!baseFiles.has(file)) {
      clashes.push({ file, table: null, reason: 'extra database' });
    } else if (!pcFiles.has(file) || !serverFiles.has(file)) {
      clashes.push({ file, table: null, reason: 'missing database' });
    }
  }
  if (clashes.length > 0) return { ok: false, clashes };

  const plans: DbPlan[] = [];
  for (const file of allFiles) {
    const plan = planDatabase(baseDir, pcDir, serverDir, file, rules[file] ?? {}, clashes);
    if (plan && plan.tables.length > 0) plans.push(plan);
  }
  if (clashes.length > 0) return { ok: false, clashes };
  if (plans.length === 0) return { ok: true, rows: 0 };

  // Stage writes in temporary copies so a failure in any database leaves every server file byte-identical.
  const workDir = mkdtempSync(join(tmpdir(), 'hub-merge-stage-'));
  try {
    const staged: { plan: DbPlan; path: string }[] = [];
    for (const plan of plans) {
      const stagedPath = join(workDir, plan.file.replaceAll('/', '__'));
      const srcPath = join(serverDir, plan.file);
      copyFileSync(srcPath, stagedPath);
      for (const suffix of ['-wal', '-shm']) {
        try {
          if (lstatSync(`${srcPath}${suffix}`).isFile()) copyFileSync(`${srcPath}${suffix}`, `${stagedPath}${suffix}`);
        } catch {
          // Sidecar absent.
        }
      }
      if (!applyPlanToCopy(stagedPath, plan, clashes)) return { ok: false, clashes };
      staged.push({ plan, path: stagedPath });
    }

    let totalRows = 0;
    for (const { plan, path } of staged) {
      const target = join(serverDir, plan.file);
      const swap = join(dirname(target), `.${basename(target)}.merge-tmp`);
      copyFileSync(path, swap);
      renameSync(swap, target);
      rmSync(`${target}-wal`, { force: true });
      rmSync(`${target}-shm`, { force: true });
      totalRows += plan.rowCount;
    }
    return { ok: true, rows: totalRows };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
