import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { mock, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { REPLICA_MAGIC, type ReplicaManifest } from './replica-archive.ts';
import { createReplicaSecondary, REPLICA_INTERVAL_MS, startReplicaSchedule } from './replica-secondary.ts';

function makeSqliteBuffer(root: string, name: string, value: string): Buffer {
  const path = join(root, name);
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE t (v TEXT);');
  db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
  db.close();
  return Buffer.alloc(0);
}

async function createDbBytes(root: string, filename: string, value: string): Promise<Buffer> {
  makeSqliteBuffer(root, filename, value);
  return readFile(join(root, filename));
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function buildArchiveBytes(manifest: ReplicaManifest, payload: Buffer): Buffer {
  const mBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
  const header = Buffer.allocUnsafe(REPLICA_MAGIC.byteLength + 4);
  REPLICA_MAGIC.copy(header, 0);
  header.writeUInt32BE(mBuf.byteLength, REPLICA_MAGIC.byteLength);
  return gzipSync(Buffer.concat([header, mBuf, payload]));
}

void test('replica secondary pulls, skips unchanged, keeps 3, rejects tampered/corrupt, and logs only outcome/size/duration', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-rep-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const backupRoot = join(root, 'backups');
  const srcScratch = join(root, 'src');
  await mkdir(srcScratch, { recursive: true });

  let currentDb = await createDbBytes(srcScratch, 'v1.db', 'one');
  let currentManifest: ReplicaManifest = {
    version: 1,
    generatedAt: 1000,
    files: [{ name: 'hub.db', sha256: sha256(currentDb), bytes: currentDb.byteLength, dataVersion: 1 }],
  };
  let currentArchive = buildArchiveBytes(currentManifest, currentDb);
  let latestCalls = 0;
  let linkUp = true;
  let clockMs = 1_700_000_000_000;
  const logs: Array<Record<string, unknown>> = [];
  const fakeToken = 'secret-node-token-never-logged';

  const fakeFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/node/backup/manifest')) {
      return Response.json(currentManifest);
    }
    if (url.endsWith('/node/backup/latest')) {
      latestCalls += 1;
      return new Response(Readable.toWeb(Readable.from(currentArchive)), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const secondary = createReplicaSecondary({
    backupRoot,
    primaryUrl: 'https://hub.example.test',
    tokenPath: join(root, 'node-token'),
    readToken: async () => ({ ok: true, token: fakeToken }),
    isLinkUp: () => linkUp,
    fetch: fakeFetch,
    now: () => new Date(clockMs),
    log: {
      info: (obj) => logs.push(obj),
      warn: (obj) => logs.push(obj),
      error: (obj) => logs.push(obj),
    },
  });

  // Initial state
  assert.deepEqual(await secondary.state(), { at: null, copies: 0, checkedAt: null });

  // 1st pull succeeds
  const r1 = await secondary.pull();
  assert.equal(r1.outcome, 'pulled');
  assert.equal(latestCalls, 1);
  assert.deepEqual(await secondary.state(), { at: clockMs, copies: 1, checkedAt: clockMs });

  // Unchanged skips /latest
  clockMs += 60_000;
  const r2 = await secondary.pull();
  assert.equal(r2.outcome, 'unchanged');
  assert.equal(latestCalls, 1);
  assert.equal((await secondary.state()).copies, 1);

  // Tampered archive is refused, no .partial left, previous replica intact
  const goodDb = await createDbBytes(srcScratch, 'v2.db', 'two');
  currentManifest = {
    version: 1,
    generatedAt: 2000,
    files: [{ name: 'hub.db', sha256: sha256(goodDb), bytes: goodDb.byteLength, dataVersion: 2 }],
  };
  currentArchive = buildArchiveBytes(currentManifest, Buffer.alloc(goodDb.byteLength, 0x41));
  const rBadHash = await secondary.pull();
  assert.equal(rBadHash.outcome, 'failed');
  assert.equal((await secondary.state()).copies, 1);
  const replicasDir = join(backupRoot, 'replicas', 'primary');
  assert.equal(
    (await readdir(replicasDir)).some((n) => n.endsWith('.partial')),
    false,
  );

  // Corrupt DB (valid SHA-256 of non-SQLite bytes -> caught by PRAGMA integrity_check)
  const garbageDb = Buffer.from('NOT-A-VALID-SQLITE-DATABASE-BYTES');
  currentManifest = {
    version: 1,
    generatedAt: 2500,
    files: [{ name: 'hub.db', sha256: sha256(garbageDb), bytes: garbageDb.byteLength, dataVersion: 3 }],
  };
  currentArchive = buildArchiveBytes(currentManifest, garbageDb);
  const rCorrupt = await secondary.pull();
  assert.equal(rCorrupt.outcome, 'failed');
  assert.equal((await secondary.state()).copies, 1);
  assert.equal(
    (await readdir(replicasDir)).some((n) => n.endsWith('.partial')),
    false,
  );

  // 3 more valid updates -> total 4 valid pulls, only newest 3 kept
  for (const label of ['two', 'three', 'four']) {
    clockMs += 60_000;
    currentDb = await createDbBytes(srcScratch, `${label}.db`, label);
    currentManifest = {
      version: 1,
      generatedAt: clockMs,
      files: [{ name: 'hub.db', sha256: sha256(currentDb), bytes: currentDb.byteLength, dataVersion: 4 }],
    };
    currentArchive = buildArchiveBytes(currentManifest, currentDb);
    const res = await secondary.pull();
    assert.equal(res.outcome, 'pulled');
  }

  const finalDirs = (await readdir(replicasDir)).toSorted();
  assert.equal(finalDirs.length, 3);
  assert.deepEqual(await secondary.state(), { at: clockMs, copies: 3, checkedAt: clockMs });

  // A pull while the link is down is skipped; once it is up the next pull sees matching hashes.
  linkUp = false;
  assert.equal((await secondary.pull()).outcome, 'offline');
  linkUp = true;
  assert.equal((await secondary.pull()).outcome, 'unchanged');

  // Log safety: only outcome/bytes/durationMs, never paths or token
  for (const entry of logs) {
    for (const key of Object.keys(entry)) {
      assert.ok(['outcome', 'bytes', 'durationMs'].includes(key), `Unexpected log key: ${key}`);
    }
    const serialized = JSON.stringify(entry);
    assert.equal(serialized.includes(fakeToken), false);
    assert.equal(serialized.includes(backupRoot), false);
  }
});

void test('replica secondary refuses symlink backup root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-rep-sym-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const realDir = join(root, 'real');
  const linkDir = join(root, 'link');
  await mkdir(realDir, { recursive: true });
  await symlink(realDir, linkDir);

  const secondary = createReplicaSecondary({
    backupRoot: linkDir,
    primaryUrl: 'https://hub.example.test',
    tokenPath: join(root, 'node-token'),
    readToken: async () => ({ ok: true, token: 'tok' }),
  });

  assert.equal((await secondary.pull()).outcome, 'failed');
  assert.deepEqual(await secondary.state(), { at: null, copies: 0, checkedAt: null });
});

void test('C1: the schedule pulls on link-up and on every reconnect, then hourly, never twice inside the interval', (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let pulls = 0;
  const schedule = startReplicaSchedule({
    pull: async () => {
      pulls += 1;
      return { outcome: 'unchanged' as const, at: null };
    },
  });
  t.after(() => schedule.stop());
  assert.equal(pulls, 0);
  // No hourly pull while the link has never come up.
  mock.timers.tick(REPLICA_INTERVAL_MS);
  assert.equal(pulls, 0);
  schedule.notifyConnected(true);
  assert.equal(pulls, 1);
  // A repeated "connected" report is not a reconnect.
  schedule.notifyConnected(true);
  assert.equal(pulls, 1);
  mock.timers.tick(REPLICA_INTERVAL_MS - 1);
  assert.equal(pulls, 1);
  mock.timers.tick(1);
  assert.equal(pulls, 2);
  // Link lost and back: one pull at once, and the hour restarts from there.
  mock.timers.tick(30 * 60_000);
  schedule.notifyConnected(false);
  schedule.notifyConnected(true);
  assert.equal(pulls, 3);
  mock.timers.tick(REPLICA_INTERVAL_MS - 1);
  assert.equal(pulls, 3);
  mock.timers.tick(1);
  assert.equal(pulls, 4);
});

void test('C2: a matching manifest moves checkedAt without writing a replica', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-rep-chk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = await createDbBytes(root, 'a.db', 'one');
  const manifest: ReplicaManifest = {
    version: 1,
    generatedAt: 1000,
    files: [{ name: 'hub.db', sha256: sha256(db), bytes: db.byteLength, dataVersion: 1 }],
  };
  const archive = buildArchiveBytes(manifest, db);
  let clockMs = 1_700_000_000_000;
  const secondary = createReplicaSecondary({
    backupRoot: join(root, 'backups'),
    primaryUrl: 'https://hub.example.test',
    tokenPath: join(root, 'node-token'),
    readToken: async () => ({ ok: true, token: 'fixture-token' }),
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return url.endsWith('/node/backup/manifest')
        ? Response.json(manifest)
        : new Response(Readable.toWeb(Readable.from(archive)), { status: 200 });
    },
    now: () => new Date(clockMs),
  });
  assert.equal((await secondary.pull()).outcome, 'pulled');
  const first = clockMs;
  clockMs += 3_600_000;
  assert.equal((await secondary.pull()).outcome, 'unchanged');
  assert.deepEqual(await secondary.state(), { at: first, copies: 1, checkedAt: clockMs });
  assert.equal((await secondary.latestReplica())?.checkedAt, clockMs);
  assert.equal((await readdir(join(root, 'backups', 'replicas', 'primary'))).length, 1);
});
