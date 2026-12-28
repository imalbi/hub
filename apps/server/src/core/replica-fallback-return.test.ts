import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { createReplicaArchiveStream, extractReplicaArchive, manifestDigest } from './replica-archive.ts';
import { fallbackFilePath, fallbackNoticeFilePath } from './replica-boot.ts';
import { createFallbackReturnWatcher, FALLBACK_RETURN_INTERVAL_MS } from './replica-fallback.ts';
import { snapshotDatabaseSources } from './replica-primary.ts';

const TIMEOUT = { timeout: 20_000 };
const now = () => new Date(Date.UTC(2026, 11, 8, 12));

/** A kept replica, the PC's fallback database, and a fake server that starts from the same data. */
async function setup(t: TestContext, files: readonly string[] = ['hub.db']) {
  const root = await mkdtemp(join(tmpdir(), 'hub-return-merge-'));
  const open: DatabaseSync[] = [];
  t.after(async () => {
    for (const db of open) db.close();
    await rm(root, { recursive: true, force: true });
  });
  const replicaDir = join(root, 'replica');
  await mkdir(replicaDir);
  const seed = new DatabaseSync(join(root, 'seed.db'));
  seed.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, text TEXT NOT NULL); INSERT INTO items VALUES ('base', 'base')`);
  open.push(seed);
  // Every file holds the same rows: what matters here is how many databases there are.
  const sources = (db: DatabaseSync) => files.map((relPath) => ({ relPath, filePath: null, db }));
  const { manifest: baseManifest } = await snapshotDatabaseSources({ list: sources(seed), destDir: replicaDir, now });
  await writeFile(join(replicaDir, 'manifest.json'), JSON.stringify(baseManifest));
  const database = async (name: string) => {
    await copyFile(join(replicaDir, 'hub.db'), join(root, name));
    const db = new DatabaseSync(join(root, name));
    open.push(db);
    return db;
  };
  const pc = await database('pc.db');
  const server = await database('server.db');
  const add = (db: DatabaseSync, id: string, text = id) => db.prepare('INSERT INTO items VALUES (?, ?)').run(id, text);
  const ids = (db: DatabaseSync) =>
    db
      .prepare('SELECT id FROM items ORDER BY id')
      .all()
      .map((row) => row.id);

  let snapshots = 0;
  const snapshot = async () => {
    const dir = join(root, `snap-${++snapshots}`);
    await mkdir(dir);
    const { manifest } = await snapshotDatabaseSources({ list: sources(server), destDir: dir, now });
    return { dir, manifest };
  };
  const serverManifest = async () => (await snapshot()).manifest;

  const pushes: { base: string | null; dir: string }[] = [];
  const faults: {
    latest?: () => Response;
    restore?: () => Response | undefined;
  } = {};
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === '/node/backup/manifest') return Response.json((await snapshot()).manifest);
    if (url.pathname === '/node/backup/latest') {
      if (faults.latest) return faults.latest();
      const { dir, manifest } = await snapshot();
      return new Response(new Uint8Array(await buffer(createReplicaArchiveStream(manifest, dir))));
    }
    assert.equal(url.pathname, '/node/backup/restore');
    const fault = faults.restore?.();
    if (fault) return fault;
    const body = init?.body;
    assert.ok(body instanceof Uint8Array);
    const dir = join(root, `pushed-${pushes.length}`);
    await extractReplicaArchive(Readable.from([Buffer.from(body)]), dir);
    pushes.push({ base: new Headers(init?.headers).get('x-hub-merge-base'), dir });
    return Response.json({ ok: true });
  };

  const normalDbPath = join(root, 'hub.db');
  const tokenPath = join(root, 'node.token');
  await writeFile(tokenPath, 'invented-node-token\n', { mode: 0o600 });
  await writeFile(fallbackFilePath(normalDbPath), '{}');
  let exits = 0;
  const watch = () => {
    const watcher = createFallbackReturnWatcher({
      fallback: {
        version: 1,
        since: 1,
        replicaFolder: '20261208T100000000Z',
        replicaAt: 1,
        manifest: baseManifest,
        returnToUrl: 'http://primary.test:4180',
        tokenPath,
        normalDbPath,
      },
      replicaDir,
      rules: {},
      backupRoot: join(root, 'backups'),
      sources: () => sources(pc),
      fetchFn,
      now,
      onExit: () => {
        exits += 1;
      },
    });
    t.after(() => watcher.close());
    return watcher;
  };
  const readIds = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return ids(db);
    } finally {
      db.close();
    }
  };
  return {
    root,
    replicaDir,
    baseManifest,
    pc,
    server,
    add,
    ids,
    readIds,
    serverManifest,
    pushes,
    faults,
    watch,
    parkedDir: join(root, 'backups', '2026-12-08-fallback'),
    parked: join(root, 'backups', '2026-12-08-fallback', 'hub.db'),
    returned: () => !existsSync(fallbackFilePath(normalDbPath)),
    noticed: () => existsSync(fallbackNoticeFilePath(normalDbPath)),
    exits: () => exits,
  };
}

void test('the PC looks for the server every 10 seconds', TIMEOUT, () => {
  assert.equal(FALLBACK_RETURN_INTERVAL_MS, 10_000);
});

void test(
  'a server that wrote meanwhile gets the merge, and the PC keeps its copy without a notice',
  TIMEOUT,
  async (t) => {
    const s = await setup(t);
    s.add(s.pc, 'from-pc');
    s.add(s.server, 'from-server');
    const built = await s.serverManifest();
    assert.equal(await s.watch().checkNow(), 'restored');
    assert.equal(s.pushes.length, 1);
    assert.equal(s.pushes[0]?.base, manifestDigest(built));
    assert.deepEqual(s.readIds(join(s.pushes[0].dir, 'hub.db')), ['base', 'from-pc', 'from-server']);
    assert.deepEqual(s.readIds(s.parked), ['base', 'from-pc']);
    assert.equal(s.returned(), true);
    assert.equal(s.noticed(), false);
    assert.equal(s.exits(), 1);
    assert.equal(existsSync(s.replicaDir), true);
  },
);

void test('a server that did not move gets the plain push, with the header too', TIMEOUT, async (t) => {
  const s = await setup(t);
  s.add(s.pc, 'from-pc');
  assert.equal(await s.watch().checkNow(), 'restored');
  assert.equal(s.pushes[0]?.base, manifestDigest(s.baseManifest));
  assert.deepEqual(s.readIds(join(s.pushes[0].dir, 'hub.db')), ['base', 'from-pc']);
});

void test('a clash pushes nothing and leaves the folder and the notice', TIMEOUT, async (t) => {
  const s = await setup(t);
  s.pc.exec(`UPDATE items SET text = 'pc'`);
  s.server.exec(`UPDATE items SET text = 'server'`);
  assert.equal(await s.watch().checkNow(), 'both-wrote');
  assert.equal(s.pushes.length, 0);
  assert.deepEqual(s.readIds(s.parked), ['base']);
  assert.equal(s.noticed(), true);
  assert.equal(s.returned(), true);
  assert.equal(s.exits(), 1);
});

void test('a clash over many databases still parks all of them, readable', TIMEOUT, async (t) => {
  const files = ['hub.db', ...Array.from({ length: 8 }, (_, i) => `modules/m${i}.db`)];
  const s = await setup(t, files);
  s.pc.exec(`UPDATE items SET text = 'pc'`);
  s.server.exec(`UPDATE items SET text = 'server'`);
  assert.equal(await s.watch().checkNow(), 'both-wrote');
  assert.equal(s.pushes.length, 0);
  for (const file of files) assert.deepEqual(s.readIds(join(s.parkedDir, file)), ['base'], file);
  assert.equal(s.noticed(), true);
});

void test('refused because the server moved again: nothing is lost and the next check succeeds', TIMEOUT, async (t) => {
  const s = await setup(t);
  s.add(s.pc, 'from-pc');
  s.add(s.server, 'from-server');
  s.faults.restore = () => {
    delete s.faults.restore;
    s.add(s.server, 'late-server');
    return new Response(null, { status: 409 });
  };
  const watcher = s.watch();
  assert.equal(await watcher.checkNow(), 'failed');
  assert.equal(s.returned(), false);
  assert.equal(s.noticed(), false);
  assert.equal(s.exits(), 0);
  // A server that stays busy is tried every 10 s: each refused push must not leave a copy behind.
  assert.deepEqual(existsSync(join(s.root, 'backups')) ? await readdir(join(s.root, 'backups')) : [], []);
  assert.deepEqual(s.ids(s.pc), ['base', 'from-pc']);
  assert.deepEqual(s.ids(s.server), ['base', 'from-server', 'late-server']);

  assert.equal(await watcher.checkNow(), 'restored');
  assert.equal(s.pushes[0]?.base, manifestDigest(await s.serverManifest()));
  assert.deepEqual(s.readIds(join(s.pushes[0].dir, 'hub.db')), ['base', 'from-pc', 'from-server', 'late-server']);
});

const offline = (): Response => {
  throw new TypeError('network down');
};

for (const [title, step, fault] of [
  ['the network drops on the download', 'latest', offline],
  ['the download is refused', 'latest', () => new Response(null, { status: 500 })],
  ['the download is cut short', 'latest', () => new Response('not an archive')],
  ['the network drops on the push', 'restore', offline],
] as const) {
  void test(`${title}: the PC stays in fallback, no notice, and tries again`, TIMEOUT, async (t) => {
    const s = await setup(t);
    s.add(s.pc, 'from-pc');
    s.add(s.server, 'from-server');
    s.faults[step] = fault;
    const watcher = s.watch();
    assert.equal(await watcher.checkNow(), 'failed');
    assert.equal(s.returned(), false);
    assert.equal(s.noticed(), false);
    assert.equal(s.exits(), 0);
    delete s.faults[step];
    assert.equal(await watcher.checkNow(), 'restored');
  });
}

for (const [title, damage] of [
  ['the replica folder is gone', (dir: string) => rm(dir, { recursive: true })],
  ['a replica database is gone', (dir: string) => rm(join(dir, 'hub.db'))],
  ['a replica database is damaged', (dir: string) => writeFile(join(dir, 'hub.db'), 'broken'.repeat(200))],
] as const) {
  void test(`${title}: the PC parks its copy and never pushes`, TIMEOUT, async (t) => {
    const s = await setup(t);
    s.add(s.pc, 'from-pc');
    s.add(s.server, 'from-server');
    await damage(s.replicaDir);
    assert.equal(await s.watch().checkNow(), 'both-wrote');
    assert.equal(s.pushes.length, 0);
    assert.equal(s.noticed(), true);
    assert.deepEqual(s.readIds(s.parked), ['base', 'from-pc']);
  });
}
