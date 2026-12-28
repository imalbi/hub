import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { openDb } from '../db/index.ts';
import { createInbox } from './inbox.ts';
import { announceServerOff, closeServerOff } from './replica-fallback.ts';
import { coreMergeRules, mergeFallbackWrites, type MergeRule, type MergeRules } from './replica-merge.ts';

const TIMEOUT = { timeout: 20_000 };
type Side = 'base' | 'pc' | 'server';

function exec(path: string, sql: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(sql);
  } finally {
    db.close();
  }
}

/** Every database file under `dir` with its digest: what "byte-identical" means here. */
function digests(dir: string) {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.db'))
      .toSorted()
      .map((name) => [
        name,
        createHash('sha256')
          .update(readFileSync(join(dir, name)))
          .digest('hex'),
      ]),
  );
}

function folders(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hub-merge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = { base: join(root, 'base'), pc: join(root, 'pc'), server: join(root, 'server') };
  mkdirSync(dirs.base);
  const file = (side: Side, name: string) => join(dirs[side], name);
  return {
    dirs,
    file,
    /** The PC and the server both start from the base. The kept replica has its manifest beside the databases. */
    fork() {
      writeFileSync(join(dirs.base, 'manifest.json'), '{}');
      cpSync(dirs.base, dirs.pc, { recursive: true });
      cpSync(dirs.base, dirs.server, { recursive: true });
      rmSync(join(dirs.pc, 'manifest.json'));
      rmSync(join(dirs.server, 'manifest.json'));
    },
    on(side: Side, sql: string, name = 'hub.db') {
      exec(file(side, name), sql);
    },
    rows(sql: string, name = 'hub.db', side: Side = 'server') {
      const db = new DatabaseSync(file(side, name), { readOnly: true });
      try {
        return db
          .prepare(sql)
          .all()
          .map((row) => Object.values(row));
      } finally {
        db.close();
      }
    },
    merge(rules: MergeRules = {}) {
      return mergeFallbackWrites({ baseDir: dirs.base, pcDir: dirs.pc, serverDir: dirs.server, rules });
    },
  };
}

function scene(t: TestContext, schemas: Record<string, string>) {
  const made = folders(t);
  for (const [name, sql] of Object.entries(schemas)) {
    mkdirSync(dirname(made.file('base', name)), { recursive: true });
    exec(made.file('base', name), sql);
  }
  made.fork();
  return made;
}

/** Merges, expects a clash at `file`/`table`, and checks nothing was written anywhere and no content leaked. */
function refused(s: ReturnType<typeof folders>, file: string, table?: string | null, rules?: MergeRules) {
  const before = { server: digests(s.dirs.server), base: digests(s.dirs.base), pc: digests(s.dirs.pc) };
  const result = s.merge(rules);
  assert.ok(!result.ok, 'expected a clash');
  assert.ok(
    result.clashes.some((c) => c.file === file && (table === undefined || c.table === table)),
    `no clash on ${file} ${String(table)}: ${JSON.stringify(result.clashes)}`,
  );
  for (const clash of result.clashes) assert.ok(clash.reason.length > 0);
  assert.doesNotMatch(JSON.stringify(result.clashes), /private/);
  assert.deepEqual({ server: digests(s.dirs.server), base: digests(s.dirs.base), pc: digests(s.dirs.pc) }, before);
}

const ITEMS = `CREATE TABLE item (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, note TEXT);
INSERT INTO item (name, note) VALUES ('one', 'n1'), ('two', 'n2');`;
const ALL_ITEMS = 'SELECT id, name, note FROM item ORDER BY id';

void test('PC changes are written and the rows only the server touched stay', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': ITEMS });
  s.on('pc', `UPDATE item SET name = 'pc' WHERE id = 1; DELETE FROM item WHERE id = 2;`);
  s.on('pc', `INSERT INTO item (id, name, note) VALUES (10, 'pc-new', NULL);`);
  s.on('server', `INSERT INTO item (id, name, note) VALUES (20, 'server-new', 'x');`);
  const pcBefore = digests(s.dirs.pc);
  const baseBefore = digests(s.dirs.base);
  assert.deepEqual(s.merge(), { ok: true, rows: 3 });
  assert.deepEqual(s.rows(ALL_ITEMS), [
    [1, 'pc', 'n1'],
    [10, 'pc-new', null],
    [20, 'server-new', 'x'],
  ]);
  assert.deepEqual(digests(s.dirs.pc), pcBefore);
  assert.deepEqual(digests(s.dirs.base), baseBefore);
});

void test('a change to or from NULL counts as a change', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': `${ITEMS} INSERT INTO item (name, note) VALUES ('three', NULL);` });
  s.on('pc', `UPDATE item SET note = NULL WHERE id = 1; UPDATE item SET note = 'filled' WHERE id = 3;`);
  assert.deepEqual(s.merge(), { ok: true, rows: 2 });
  assert.deepEqual(s.rows('SELECT note FROM item ORDER BY id'), [[null], ['n2'], ['filled']]);
});

for (const [title, pc, server] of [
  [
    'the same new id',
    `INSERT INTO item VALUES (3, 'pc-private', 'a')`,
    `INSERT INTO item VALUES (3, 'server-private', 'b')`,
  ],
  [
    'the same column of one row',
    `UPDATE item SET name = 'pc-private' WHERE id = 1`,
    `UPDATE item SET name = 'server-private' WHERE id = 1`,
  ],
  [
    'other columns of one row',
    `UPDATE item SET name = 'pc-private' WHERE id = 1`,
    `UPDATE item SET note = 'server-private' WHERE id = 1`,
  ],
  [
    'delete on the PC, change on the server',
    `DELETE FROM item WHERE id = 1`,
    `UPDATE item SET name = 'server-private' WHERE id = 1`,
  ],
  [
    'change on the PC, delete on the server',
    `UPDATE item SET name = 'pc-private' WHERE id = 1`,
    `DELETE FROM item WHERE id = 1`,
  ],
] as const) {
  void test(`clash: ${title}, and no other PC row goes through`, TIMEOUT, (t) => {
    const s = scene(t, { 'hub.db': ITEMS });
    s.on('pc', `UPDATE item SET note = 'clean' WHERE id = 2; ${pc}`);
    s.on('server', server);
    refused(s, 'hub.db', 'item');
  });
}

for (const [title, sql] of [
  ['both deleted', `DELETE FROM item WHERE id = 1`],
  ['the same change', `UPDATE item SET name = 'same' WHERE id = 1`],
  ['the same new row', `INSERT INTO item VALUES (3, 'same', 'same')`],
] as const) {
  void test(`no clash and nothing to write: ${title} on both sides`, TIMEOUT, (t) => {
    const s = scene(t, { 'hub.db': ITEMS });
    s.on('pc', sql);
    s.on('server', sql);
    const before = s.rows(ALL_ITEMS);
    assert.deepEqual(s.merge(), { ok: true, rows: 0 });
    assert.deepEqual(s.rows(ALL_ITEMS), before);
  });
}

void test('text and composite primary keys are compared as keys', TIMEOUT, (t) => {
  const s = scene(t, {
    'hub.db': `CREATE TABLE day (site TEXT, day TEXT, n INTEGER, PRIMARY KEY (site, day));
      CREATE TABLE zone (zone TEXT PRIMARY KEY, "values" TEXT);
      INSERT INTO day VALUES ('a', 'd1', 1), ('a', 'd2', 1); INSERT INTO zone VALUES ('z', 'v');`,
  });
  s.on('pc', `UPDATE day SET n = 2 WHERE day = 'd1'; UPDATE zone SET "values" = 'pc';`);
  s.on('server', `UPDATE day SET n = 3 WHERE day = 'd2';`);
  assert.deepEqual(s.merge(), { ok: true, rows: 2 });
  assert.deepEqual(s.rows('SELECT day, n FROM day ORDER BY day'), [
    ['d1', 2],
    ['d2', 3],
  ]);
  assert.deepEqual(s.rows('SELECT "values" FROM zone'), [['pc']]);
});

// The child table sorts before its parent, so writing table by table meets the child first.
const FAMILY = `CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE a_child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id) ON DELETE CASCADE);
INSERT INTO parent VALUES (1, 'p');`;

void test('a parent and its child added on the PC arrive, and a parent deleted with its child too', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': `${FAMILY} INSERT INTO a_child VALUES (1, 1);` });
  s.on('pc', `INSERT INTO parent VALUES (2, 'q'); INSERT INTO a_child VALUES (2, 2); DELETE FROM parent WHERE id = 1;`);
  assert.equal(s.merge().ok, true);
  assert.deepEqual(s.rows('SELECT id FROM parent'), [[2]]);
  assert.deepEqual(s.rows('SELECT id, parent_id FROM a_child'), [[2, 2]]);
});

for (const [title, pc, server] of [
  ['the PC deletes a parent whose child the server added', `DELETE FROM parent`, `INSERT INTO a_child VALUES (1, 1)`],
  ['the server deletes a parent whose child the PC added', `INSERT INTO a_child VALUES (1, 1)`, `DELETE FROM parent`],
] as const) {
  void test(`clash: ${title}`, TIMEOUT, (t) => {
    const s = scene(t, { 'hub.db': FAMILY });
    s.on('pc', pc);
    s.on('server', server);
    refused(s, 'hub.db');
  });
}

void test('clash: a unique value taken by another row, after rows that would have gone through', TIMEOUT, (t) => {
  const s = scene(t, {
    'hub.db': `CREATE TABLE person (id INTEGER PRIMARY KEY, mail TEXT UNIQUE);`,
  });
  s.on('pc', `INSERT INTO person VALUES (1, 'a@example.test'), (2, 'b@example.test'), (3, 'private@example.test');`);
  s.on('server', `INSERT INTO person VALUES (9, 'private@example.test');`);
  refused(s, 'hub.db', 'person');
});

const NO_KEY = `CREATE TABLE history (song TEXT, at INTEGER);
INSERT INTO history VALUES ('a', 1), ('a', 1), ('b', NULL);`;
const HISTORY = 'SELECT song, at FROM history ORDER BY song, at';

for (const [title, pc, server, expected] of [
  [
    'one more copy of a repeated row',
    `INSERT INTO history VALUES ('a', 1)`,
    '',
    [
      ['a', 1],
      ['a', 1],
      ['a', 1],
      ['b', null],
    ],
  ],
  [
    'one copy of a repeated row removed',
    `DELETE FROM history WHERE rowid = 1`,
    '',
    [
      ['a', 1],
      ['b', null],
    ],
  ],
  [
    'a row with NULL removed',
    `DELETE FROM history WHERE song = 'b'`,
    '',
    [
      ['a', 1],
      ['a', 1],
    ],
  ],
  [
    'different rows on each side',
    `INSERT INTO history VALUES ('c', 3)`,
    `INSERT INTO history VALUES ('d', 4)`,
    [
      ['a', 1],
      ['a', 1],
      ['b', null],
      ['c', 3],
      ['d', 4],
    ],
  ],
  [
    'the same copy added on both',
    `INSERT INTO history VALUES ('a', 1)`,
    `INSERT INTO history VALUES ('a', 1)`,
    [
      ['a', 1],
      ['a', 1],
      ['a', 1],
      ['b', null],
    ],
  ],
] as const) {
  void test(`a table without a key merges as rows: ${title}`, TIMEOUT, (t) => {
    const s = scene(t, { 'hub.db': NO_KEY });
    s.on('pc', pc);
    s.on('server', server);
    assert.equal(s.merge().ok, true);
    assert.deepEqual(s.rows(HISTORY), expected);
  });
}

void test('clash: the count of one repeated row moved differently on each side', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': NO_KEY });
  s.on('pc', `DELETE FROM history WHERE rowid = 1`);
  s.on('server', `INSERT INTO history VALUES ('a', 1)`);
  refused(s, 'hub.db', 'history');
});

const TWO = { 'hub.db': ITEMS, 'modules/x.db': ITEMS };

void test('several databases merge together', TIMEOUT, (t) => {
  const s = scene(t, TWO);
  s.on('pc', `UPDATE item SET name = 'pc' WHERE id = 1`);
  s.on('pc', `UPDATE item SET name = 'pc-x' WHERE id = 2`, 'modules/x.db');
  assert.deepEqual(s.merge(), { ok: true, rows: 2 });
  assert.deepEqual(s.rows('SELECT name FROM item WHERE id = 1'), [['pc']]);
  assert.deepEqual(s.rows('SELECT name FROM item WHERE id = 2', 'modules/x.db'), [['pc-x']]);
});

for (const [clashing, clean] of [
  ['modules/x.db', 'hub.db'],
  ['hub.db', 'modules/x.db'],
] as const) {
  void test(`a clash in ${clashing} leaves every server copy byte-identical`, TIMEOUT, (t) => {
    const s = scene(t, TWO);
    s.on('pc', `UPDATE item SET name = 'clean' WHERE id = 1`, clean);
    s.on('pc', `UPDATE item SET name = 'pc' WHERE id = 1`, clashing);
    s.on('server', `UPDATE item SET name = 'server' WHERE id = 1`, clashing);
    refused(s, clashing, 'item');
  });
}

void test('a damaged server database stops the merge before any other copy is written', TIMEOUT, (t) => {
  const s = scene(t, TWO);
  s.on('pc', `UPDATE item SET name = 'pc' WHERE id = 1`);
  writeFileSync(s.file('server', 'modules/x.db'), 'not a database'.repeat(100));
  const before = digests(s.dirs.server);
  let ok = false;
  try {
    ok = s.merge().ok;
  } catch {
    // Throwing is as good as refusing: what counts is what is on disk.
  }
  assert.equal(ok, false);
  assert.deepEqual(digests(s.dirs.server), before);
});

for (const [title, side, sql] of [
  ['a table missing on the server', 'server', 'DROP TABLE item'],
  ['a table missing on the PC', 'pc', 'DROP TABLE item'],
  ['a new table on the server', 'server', 'CREATE TABLE extra (id INTEGER PRIMARY KEY)'],
  ['a new column on the server', 'server', 'ALTER TABLE item ADD extra TEXT'],
  ['a new column on the PC', 'pc', 'ALTER TABLE item ADD extra TEXT'],
  ['a new index on the server', 'server', 'CREATE UNIQUE INDEX item_name ON item (name)'],
] as const) {
  void test(`a different schema stops the merge: ${title}`, TIMEOUT, (t) => {
    const s = scene(t, TWO);
    s.on('pc', `UPDATE item SET note = 'clean' WHERE id = 1`);
    s.on(side, sql, 'modules/x.db');
    refused(s, 'modules/x.db');
  });
}

for (const side of ['pc', 'server'] as const) {
  void test(`a database missing on the ${side} side stops the merge`, TIMEOUT, (t) => {
    const s = scene(t, TWO);
    s.on('pc', `UPDATE item SET name = 'pc' WHERE id = 1`);
    rmSync(s.file(side, 'modules/x.db'));
    refused(s, 'modules/x.db', null);
    assert.equal(existsSync(s.file(side, 'modules/x.db')), false);
  });

  void test(`an extra database on the ${side} side stops the merge`, TIMEOUT, (t) => {
    const s = scene(t, TWO);
    s.on('pc', `UPDATE item SET name = 'pc' WHERE id = 1`);
    s.on(side, ITEMS, 'modules/y.db');
    refused(s, 'modules/y.db', null);
  });
}

void test('ignore: a PC change is never written, clash or not', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': ITEMS });
  s.on('pc', `UPDATE item SET name = 'pc'; INSERT INTO item VALUES (3, 'pc', 'pc')`);
  s.on('server', `UPDATE item SET name = 'server' WHERE id = 1`);
  const before = s.rows(ALL_ITEMS);
  assert.deepEqual(s.merge({ 'hub.db': { item: { ignore: true } } }), { ok: true, rows: 0 });
  assert.deepEqual(s.rows(ALL_ITEMS), before);
});

void test('serverWins: clashing rows stay the server ones, the rest of the PC goes through', TIMEOUT, (t) => {
  const s = scene(t, {
    'hub.db': `${ITEMS} INSERT INTO item (name, note) VALUES ('three', 'n3'), ('four', 'n4');`,
  });
  s.on(
    'pc',
    `UPDATE item SET name = 'pc' WHERE id IN (1, 2); DELETE FROM item WHERE id = 3;
     UPDATE item SET name = 'pc' WHERE id = 4; INSERT INTO item VALUES (5, 'pc', 'pc'), (6, 'pc', 'pc')`,
  );
  s.on(
    'server',
    `UPDATE item SET name = 'server' WHERE id IN (1, 3); DELETE FROM item WHERE id = 4;
     INSERT INTO item VALUES (5, 'server', 'server')`,
  );
  assert.deepEqual(s.merge({ 'hub.db': { item: { serverWins: true } } }), { ok: true, rows: 2 });
  assert.deepEqual(s.rows('SELECT id, name FROM item ORDER BY id'), [
    [1, 'server'],
    [2, 'pc'],
    [3, 'server'],
    [5, 'server'],
    [6, 'pc'],
  ]);
});

void test('renumber: a row equal to one the base already had is still a new row', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': ITEMS });
  s.on('pc', `INSERT INTO item VALUES (3, 'one', 'n1')`);
  s.on('server', `INSERT INTO item VALUES (3, 'server', 's')`);
  assert.deepEqual(s.merge(RENUMBER), { ok: true, rows: 1 });
  assert.deepEqual(s.rows(`SELECT count(*) FROM item WHERE name = 'one'`), [[2]]);
});

// The server accepted the push and the answer got lost: the PC merges again onto data that holds its rows.
void test('a second merge of the same PC writes adds nothing', TIMEOUT, (t) => {
  const s = scene(t, {
    'hub.db': `${ITEMS} CREATE TABLE history (song TEXT); INSERT INTO history VALUES ('a');
      CREATE TABLE call (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at INTEGER);`,
  });
  s.on(
    'pc',
    `UPDATE item SET name = 'pc' WHERE id = 1; DELETE FROM item WHERE id = 2;
     INSERT INTO item VALUES (10, 'pc-new', NULL); INSERT INTO history VALUES ('a');
     INSERT INTO call VALUES (1, 'taken-id', NULL), (2, 'free-id', 2)`,
  );
  s.on('server', `INSERT INTO call VALUES (1, 'server', 1)`);
  const rules: MergeRules = { 'hub.db': { call: { renumber: true } } };
  assert.equal(s.merge(rules).ok, true);
  const merged = digests(s.dirs.server);
  assert.deepEqual(s.merge(rules), { ok: true, rows: 0 });
  assert.deepEqual(digests(s.dirs.server), merged);
  assert.deepEqual(s.rows('SELECT name FROM call ORDER BY name'), [['free-id'], ['server'], ['taken-id']]);
});

const SKIP: MergeRules = { 'hub.db': { item: { skipColumns: ['note'] } } };

void test('skipColumns: a skipped column is neither compared nor written', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': ITEMS });
  s.on('pc', `UPDATE item SET note = 'pc' WHERE id = 2; UPDATE item SET name = 'pc', note = 'pc' WHERE id = 1`);
  s.on('server', `UPDATE item SET note = 'server'`);
  assert.deepEqual(s.merge(SKIP), { ok: true, rows: 1 });
  assert.deepEqual(s.rows(ALL_ITEMS), [
    [1, 'pc', 'server'],
    [2, 'two', 'server'],
  ]);
});

void test('skipColumns: the other columns of the row still clash', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': ITEMS });
  s.on('pc', `UPDATE item SET name = 'pc-private' WHERE id = 1`);
  s.on('server', `UPDATE item SET name = 'server-private' WHERE id = 1`);
  refused(s, 'hub.db', 'item', SKIP);
});

const RENUMBER: MergeRules = { 'hub.db': { item: { renumber: true } } };

void test('renumber: a new row whose id is taken gets a new one', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': ITEMS });
  s.on('pc', `INSERT INTO item VALUES (3, 'pc-a', 'a'), (4, 'pc-b', 'b')`);
  s.on('server', `INSERT INTO item VALUES (3, 'server', 's')`);
  assert.deepEqual(s.merge(RENUMBER), { ok: true, rows: 2 });
  assert.deepEqual(s.rows('SELECT name FROM item WHERE id = 3'), [['server']]);
  assert.deepEqual(s.rows('SELECT name FROM item ORDER BY name'), [['one'], ['pc-a'], ['pc-b'], ['server'], ['two']]);
});

void test('renumber: a changed old row still clashes', TIMEOUT, (t) => {
  const s = scene(t, { 'hub.db': ITEMS });
  s.on('pc', `UPDATE item SET name = 'pc-private' WHERE id = 1`);
  s.on('server', `UPDATE item SET name = 'server-private' WHERE id = 1`);
  refused(s, 'hub.db', 'item', RENUMBER);
});

void test('a rule belongs to one database, and a table with no rule is owner data', TIMEOUT, (t) => {
  const s = scene(t, TWO);
  s.on('pc', `UPDATE item SET name = 'pc' WHERE id = 1`, 'modules/x.db');
  s.on('server', `UPDATE item SET name = 'server' WHERE id = 1`, 'modules/x.db');
  refused(s, 'modules/x.db', 'item', { 'hub.db': { item: { serverWins: true } } });
});

// The real core schema from here on, so a renamed table or column fails.
function core(t: TestContext, seed = '') {
  const s = folders(t);
  openDb(s.file('base', 'hub.db')).$client.close();
  if (seed) s.on('base', seed);
  s.fork();
  return s;
}

const CORE: MergeRules = { 'hub.db': coreMergeRules };

void test('the core service list is exactly decision 9, on tables and columns that exist', TIMEOUT, (t) => {
  assert.deepEqual(coreMergeRules, {
    theme_choice: { ignore: true },
    jobs: { serverWins: true },
    job_schedules: { skipColumns: ['last_run_at', 'last_outcome', 'last_message'] },
    devices: { skipColumns: ['last_seen_at', 'last_seen_ip'] },
    agent_results: { renumber: true },
    agent_calls: { renumber: true },
    pomodoro_sessions: { renumber: true },
  });
  const s = core(t);
  for (const [table, rule] of Object.entries<MergeRule>(coreMergeRules)) {
    const columns = s.rows(`SELECT name FROM pragma_table_info('${table}')`).map(([name]) => name);
    assert.ok(columns.length > 0, table);
    for (const column of rule.skipColumns ?? []) assert.ok(columns.includes(column), `${table}.${column}`);
  }
  assert.deepEqual(s.merge(CORE), { ok: true, rows: 0 });
});

void test('theme_choice: the choice the takeover put on the PC is never sent', TIMEOUT, (t) => {
  const s = core(t);
  s.on('pc', `INSERT INTO theme_choice (id, choice, updated_at) VALUES (1, 'pc', 2)`);
  assert.deepEqual(s.merge(CORE), { ok: true, rows: 0 });
  assert.deepEqual(s.rows('SELECT * FROM theme_choice'), []);
});

void test('jobs: the server row stays on a clash, a new PC job arrives', TIMEOUT, (t) => {
  const s = core(t, `INSERT INTO jobs (id, action, status, started_at) VALUES ('j1', 'invented.run', 'running', 1)`);
  s.on(
    'pc',
    `UPDATE jobs SET status = 'failed', end_reason = 'process_interrupted', ended_at = 2;
    INSERT INTO jobs (id, action, status, started_at) VALUES ('j2', 'invented.run', 'done', 3)`,
  );
  s.on('server', `UPDATE jobs SET status = 'done', ended_at = 4`);
  assert.equal(s.merge(CORE).ok, true);
  assert.deepEqual(s.rows('SELECT id, status, ended_at FROM jobs ORDER BY id'), [
    ['j1', 'done', 4],
    ['j2', 'done', null],
  ]);
});

void test('job_schedules: run times stay the server ones, the owner choices come back', TIMEOUT, (t) => {
  const s = core(
    t,
    `INSERT INTO job_schedules (id, action, kind, every_minutes) VALUES ('s1', 'invented.run', 'every', 60)`,
  );
  s.on('pc', `UPDATE job_schedules SET enabled = 0, last_run_at = 2, last_outcome = 'ok', last_message = 'pc'`);
  s.on('server', `UPDATE job_schedules SET last_run_at = 3, last_outcome = 'failed', last_message = 'server'`);
  assert.equal(s.merge(CORE).ok, true);
  assert.deepEqual(s.rows('SELECT enabled, last_run_at, last_outcome, last_message FROM job_schedules'), [
    [0, 3, 'failed', 'server'],
  ]);
});

void test('job_schedules: the same choice changed on both sides is still a clash', TIMEOUT, (t) => {
  const s = core(
    t,
    `INSERT INTO job_schedules (id, action, kind, every_minutes) VALUES ('s1', 'invented.run', 'every', 60)`,
  );
  s.on('pc', `UPDATE job_schedules SET every_minutes = 15`);
  s.on('server', `UPDATE job_schedules SET every_minutes = 30`);
  refused(s, 'hub.db', 'job_schedules', CORE);
});

void test('devices: last seen stays the server one, a rename and a new device arrive', TIMEOUT, (t) => {
  const s = core(t, `INSERT INTO devices (id, name, token_hash, created_at, last_seen_at) VALUES (1, 'a', 'h1', 1, 1)`);
  s.on(
    'pc',
    `UPDATE devices SET name = 'renamed', last_seen_at = 2, last_seen_ip = '192.0.2.1';
    INSERT INTO devices (id, name, token_hash, created_at, last_seen_at) VALUES (2, 'b', 'h2', 2, 2)`,
  );
  s.on('server', `UPDATE devices SET last_seen_at = 3, last_seen_ip = '192.0.2.3'`);
  assert.equal(s.merge(CORE).ok, true);
  assert.deepEqual(s.rows('SELECT name, last_seen_ip FROM devices ORDER BY id'), [
    ['renamed', '192.0.2.3'],
    ['b', null],
  ]);
  assert.deepEqual(s.rows('SELECT last_seen_at FROM devices WHERE id = 1'), [[3]]);
});

for (const [table, label, insert] of [
  [
    'agent_results',
    'title',
    (v: string) => `INSERT INTO agent_results (id, writer, created_at, title, summary) VALUES (1, 'w', 1, '${v}', '')`,
  ],
  [
    'agent_calls',
    'name',
    (v: string) => `INSERT INTO agent_calls (id, name, action, input, result, duration_ms, created_at)
      VALUES (1, '${v}', 'invented.run', '{}', 'ok', 1, 1)`,
  ],
  [
    'pomodoro_sessions',
    'tag',
    (v: string) => `INSERT INTO pomodoro_sessions (id, kind, started_at, tag) VALUES (1, 'focus', 1, '${v}')`,
  ],
] as const) {
  void test(`${table}: both new rows with one id are kept`, TIMEOUT, (t) => {
    const s = core(t);
    s.on('pc', insert('from-pc'));
    s.on('server', insert('from-server'));
    assert.deepEqual(s.merge(CORE), { ok: true, rows: 1 });
    assert.deepEqual(s.rows(`SELECT ${label} FROM ${table} WHERE id = 1`), [['from-server']]);
    assert.deepEqual(s.rows(`SELECT ${label} FROM ${table} ORDER BY ${label}`), [['from-pc'], ['from-server']]);
  });
}

void test('an owner table of the core schema clashes', TIMEOUT, (t) => {
  const s = core(
    t,
    `INSERT INTO notes (id, text, for_day, source, created_at, updated_at) VALUES ('n', 't', '2026-12-01', 'desk', 1, 1)`,
  );
  s.on('pc', `UPDATE notes SET text = 'pc-private'`);
  s.on('server', `UPDATE notes SET text = 'server-private'`);
  refused(s, 'hub.db', 'notes', CORE);
});

void test('the Inbox item the PC wrote at takeover arrives beside a server one, and gets closed', TIMEOUT, (t) => {
  const s = core(t);
  const now = new Date(Date.UTC(2026, 11, 8, 12));
  const inboxOn = (side: Side, run: (inbox: ReturnType<typeof createInbox>) => void) => {
    const db = openDb(s.file(side, 'hub.db'));
    try {
      run(createInbox({ db, now: () => now.getTime() }));
    } finally {
      db.$client.close();
    }
  };
  inboxOn('pc', (inbox) =>
    announceServerOff(
      inbox,
      {
        version: 1,
        since: now.getTime() - 60_000,
        replicaFolder: '20261208T110000000Z',
        replicaAt: now.getTime() - 3_600_000,
        manifest: {
          version: 1,
          generatedAt: 1,
          files: [{ name: 'hub.db', sha256: 'a'.repeat(64), bytes: 1, dataVersion: 1 }],
        },
        returnToUrl: 'http://primary.test:4180',
        tokenPath: '/nowhere',
        normalDbPath: '/nowhere',
      },
      now,
    ),
  );
  inboxOn('server', (inbox) => void inbox.write({ writer: 'system', title: 'Invented server item', summary: 'x' }));
  assert.equal(s.merge(CORE).ok, true);
  inboxOn('server', (inbox) => {
    closeServerOff(inbox);
    assert.deepEqual(
      inbox
        .list()
        .map(({ title, outcome }) => [title, outcome])
        .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
      [
        ['Il server non risponde', 'Rientrato'],
        ['Invented server item', null],
      ],
    );
  });
});
