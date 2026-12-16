import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { moduleDbPath, openDatabase, openDb } from './index.ts';
import { deskLayouts, pomodoroSessions } from './schema.ts';

void test('migrations apply and a row round-trips', async () => {
  const db = openDb(':memory:');
  const startedAt = new Date('2026-11-04T10:00:00Z');
  await db.insert(pomodoroSessions).values({ kind: 'focus', startedAt });
  const rows = await db.select().from(pomodoroSessions);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.kind, 'focus');
  assert.equal(rows[0]?.completed, false);
  assert.deepEqual(rows[0]?.startedAt, startedAt);
  db.$client.close();
});

void test('a file database waits for a lock held by another connection instead of failing at once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-db-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = openDb(join(root, 'hub.db'));
  t.after(() => db.$client.close());
  assert.equal(db.$client.prepare('PRAGMA busy_timeout').get()?.timeout, 5000);
});

void test('a module database path sits next to the core file, and stays in memory with an in-memory core', () => {
  assert.equal(moduleDbPath(':memory:', 'notes'), ':memory:');
  assert.equal(moduleDbPath('/state/hub/hub.db', 'notes'), '/state/hub/modules/notes.db');
});

void test('a failed migration closes the handle and rethrows; a missing folder is a failure too', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-db-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '20261105000000_bad'), { recursive: true });
  await writeFile(join(root, '20261105000000_bad', 'migration.sql'), 'this is not sql;');
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  assert.throws(() => openDatabase(':memory:', root));
  assert.equal(close.mock.callCount(), 1);
  assert.throws(() => openDatabase(':memory:', join(root, 'missing')));
  assert.equal(close.mock.callCount(), 2);
});

void test('the reference migration preserves old notes with null references', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-notes-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = fileURLToPath(new URL('../../drizzle', import.meta.url));
  const before = join(root, 'before');
  for (const name of (await readdir(core)).filter((folder) => folder < '20261117143855_note_references'))
    await cp(join(core, name), join(before, name), { recursive: true });
  const file = join(root, 'hub.db');
  const old = openDatabase(file, before);
  old.$client.exec(
    "INSERT INTO notes (id, text, for_day, source, created_at, updated_at) VALUES ('1', 'one', '2026-01-01', 'desk', 1, 1), ('2', 'two', '2026-01-01', 'desk', 2, 2)",
  );
  old.$client.close();
  const db = openDb(file);
  t.after(() => db.$client.close());
  assert.deepEqual(
    db.$client
      .prepare('SELECT id, about_source, about_id, about_title FROM notes ORDER BY id')
      .all()
      .map((row) => Object.values(row)),
    [
      ['1', null, null, null],
      ['2', null, null, null],
    ],
  );
});

void test('the migration that retires the zone boards deletes every layout but the overview one', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-db-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = fileURLToPath(new URL('../../drizzle', import.meta.url));
  const folders = await readdir(core);
  const retire = folders.find((name) => name.endsWith('_overview_only_layouts'));
  assert.ok(retire, 'the migration exists');
  // The database as it was before the step: every migration except the new one, with a board for each old zone.
  const before = join(root, 'before');
  for (const name of folders.filter((folder) => folder !== retire))
    await cp(join(core, name), join(before, name), { recursive: true });
  const file = join(root, 'state', 'hub.db');
  const old = openDatabase(file, before);
  const updatedAt = new Date('2026-11-05T10:00:00Z');
  for (const zone of ['overview', 'study', 'media', 'system', 'devices'])
    old
      .insert(deskLayouts)
      .values({ zone, items: [{ widget: 'pomodoro', size: 'medium', x: 0, y: 0 }], updatedAt })
      .run();
  old.$client.close();
  const db = openDb(file);
  t.after(() => db.$client.close());
  assert.deepEqual(
    db
      .select()
      .from(deskLayouts)
      .all()
      .map((row) => row.zone),
    ['overview'],
  );
});

void test('the series migration preserves existing events', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-calendar-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = fileURLToPath(new URL('../../drizzle', import.meta.url));
  const before = join(root, 'before');
  for (const name of (await readdir(core)).filter((folder) => folder < '20261118080219_calendar_series'))
    await cp(join(core, name), join(before, name), { recursive: true });
  const file = join(root, 'hub.db');
  const old = openDatabase(file, before);
  old.$client.exec(
    "INSERT INTO calendar_events (id, title, day, source, created_at, updated_at) VALUES ('1', 'one', '2026-01-01', 'desk', 1, 1), ('2', 'two', '2026-01-02', 'desk', 2, 2)",
  );
  old.$client.close();
  const db = openDb(file);
  t.after(() => db.$client.close());
  assert.deepEqual(
    db.$client
      .prepare('SELECT id, title, series_id, series_day FROM calendar_events ORDER BY id')
      .all()
      .map((row) => Object.values(row)),
    [
      ['1', 'one', null, null],
      ['2', 'two', null, null],
    ],
  );
});

void test('device metadata migration preserves existing pairings without inventing an IP', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-devices-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = fileURLToPath(new URL('../../drizzle', import.meta.url));
  const before = join(root, 'before');
  for (const name of (await readdir(core)).filter((folder) => folder < '20261125214335_demonic_daimon_hellstrom'))
    await cp(join(core, name), join(before, name), { recursive: true });
  const file = join(root, 'hub.db');
  const old = openDatabase(file, before);
  old.$client.exec(
    "INSERT INTO devices (name, token_hash, created_at, last_seen_at) VALUES ('Test phone', 'saved-hash', 100, 200)",
  );
  old.$client.close();
  const db = openDb(file);
  t.after(() => db.$client.close());
  assert.deepEqual(
    db.$client
      .prepare('SELECT name, token_hash, created_at, last_seen_at, last_seen_ip FROM devices')
      .all()
      .map((row) => Object.values(row)),
    [['Test phone', 'saved-hash', 100, 200, null]],
  );
});

void test('the people migration gives each relative a calendar, follows series and leaves the owner null', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-people-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = fileURLToPath(new URL('../../drizzle', import.meta.url));
  const people = (await readdir(core)).find((folder) => folder.endsWith('_new_sprite')) ?? '';
  const before = join(root, 'before');
  for (const name of (await readdir(core)).filter((folder) => folder < people))
    await cp(join(core, name), join(before, name), { recursive: true });
  const file = join(root, 'hub.db');
  const old = openDatabase(file, before);
  old.$client.exec(`
    INSERT INTO calendar_events (id, title, day, start, end, kind, person, source, created_at, updated_at) VALUES
      ('e1', 'Dentista', '2026-12-14', '10:00', NULL, 'event', NULL, 'desk', 1, 1),
      ('e2', 'Turno', '2026-12-14', '08:00', '16:00', 'shift', 'Elsa', 'desk', 1, 1),
      ('e3', 'Turno', '2026-12-15', '08:00', '16:00', 'shift', ' elsa ', 'desk', 1, 1),
      ('e4', 'Notte', '2026-12-15', '22:00', '06:00', 'shift', 'Marco', 'desk', 1, 1);
    INSERT INTO calendar_series (id, title, kind, person, days, from_day, source, created_at, updated_at) VALUES
      ('s1', 'Turni', 'shift', 'ELSA', '[{"weekday":1,"start":"08:00","end":"16:00"}]', '2026-12-01', 'desk', 1, 1),
      ('s2', 'Palestra', 'event', NULL, '[{"weekday":2,"start":"18:00","end":null}]', '2026-12-01', 'desk', 1, 1)`);
  old.$client.close();
  const db = openDb(file);
  t.after(() => db.$client.close());
  const read = () => ({
    people: db.$client.prepare('SELECT lower(name) AS name FROM calendar_people ORDER BY name').all(),
    events: db.$client
      .prepare(
        'SELECT e.id AS id, p.name AS name FROM calendar_events e LEFT JOIN calendar_people p ON p.id = e.person_id ORDER BY e.id',
      )
      .all(),
    series: db.$client
      .prepare(
        'SELECT s.id AS id, p.name AS name FROM calendar_series s LEFT JOIN calendar_people p ON p.id = s.person_id ORDER BY s.id',
      )
      .all(),
  });
  const first = read();
  assert.deepEqual(
    first.people.map((row) => row.name),
    ['elsa', 'marco'],
  );
  assert.deepEqual(
    first.events.map((row) => [row.id, row.name === null ? null : String(row.name).toLowerCase()]),
    [
      ['e1', null],
      ['e2', 'elsa'],
      ['e3', 'elsa'],
      ['e4', 'marco'],
    ],
  );
  assert.deepEqual(
    first.series.map((row) => [row.id, row.name === null ? null : String(row.name).toLowerCase()]),
    [
      ['s1', 'elsa'],
      ['s2', null],
    ],
  );
  // The backfill statements alone are safe to run again.
  const sql = await readFile(join(core, people, 'migration.sql'), 'utf8');
  for (const statement of sql.split('--> statement-breakpoint').slice(4)) db.$client.exec(statement);
  assert.deepEqual(read(), first);
});
