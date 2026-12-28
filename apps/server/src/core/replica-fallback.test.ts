import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Readable } from 'node:stream';
import { extractReplicaArchive, manifestDigest, type ReplicaManifest } from './replica-archive.ts';
import { fallbackFilePath, fallbackNoticeFilePath, type FallbackRuntime } from './replica-boot.ts';
import { createFallbackEnterWatcher, createFallbackReturnWatcher, primaryIsUp } from './replica-fallback.ts';

function sampleManifest(sha = 'a'.repeat(64)): ReplicaManifest {
  return {
    version: 1,
    generatedAt: 1_700_000_000_000,
    files: [{ name: 'hub.db', sha256: sha, bytes: 4096, dataVersion: 1 }],
  };
}

void test('createFallbackEnterWatcher cancels when link recovers and does nothing without a replica', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-fallback-enter-cancel-'));
  try {
    const dbPath = join(dir, 'hub.db');
    let entered = 0;

    const watcher = createFallbackEnterWatcher({
      dbPath,
      afterMs: 25,
      latestReplica: async () => ({
        folderName: '20261208T100000000Z',
        at: 1_700_000_000_000,
        manifest: sampleManifest(),
      }),
      onEnter: () => {
        entered += 1;
      },
    });

    watcher.notifyConnected(false);
    await new Promise((r) => setTimeout(r, 10));
    watcher.notifyConnected(true);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(entered, 0);
    assert.equal(existsSync(fallbackFilePath(dbPath)), false);
    await watcher.close();

    const noReplica = createFallbackEnterWatcher({
      dbPath,
      afterMs: 15,
      latestReplica: async () => null,
      onEnter: () => {
        entered += 1;
      },
    });
    noReplica.notifyConnected(false);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(entered, 0);
    assert.equal(existsSync(fallbackFilePath(dbPath)), false);
    await noReplica.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('createFallbackEnterWatcher writes fallback.json and calls onEnter after delay when replica exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-fallback-enter-trigger-'));
  try {
    const dbPath = join(dir, 'hub.db');
    let entered = 0;
    const manifest = sampleManifest();

    const watcher = createFallbackEnterWatcher({
      dbPath,
      afterMs: 15,
      latestReplica: async () => ({
        folderName: '20261208T100000000Z',
        at: 1_700_000_000_000,
        manifest,
      }),
      onEnter: () => {
        entered += 1;
      },
      now: () => new Date(1_700_000_060_000),
    });

    watcher.notifyConnected(false);
    await new Promise((r) => setTimeout(r, 50));
    await watcher.close();

    assert.equal(entered, 1);
    const written = JSON.parse(await readFile(fallbackFilePath(dbPath), 'utf8'));
    assert.equal(written.version, 1);
    assert.equal(written.since, 1_700_000_060_000);
    assert.equal(written.replicaFolder, '20261208T100000000Z');
    assert.deepEqual(written.manifest, manifest);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('createFallbackReturnWatcher handles offline, unchanged primary push, and both-wrote conflict', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-fallback-return-'));
  try {
    const normalDbPath = join(dir, 'hub.db');
    const tokenPath = join(dir, 'node.token');
    await writeFile(tokenPath, 'secret-node-token\n', { mode: 0o600 });

    const fallbackDb = new DatabaseSync(join(dir, 'fallback-live.db'));
    try {
      fallbackDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)');
      fallbackDb.prepare('INSERT INTO items (text) VALUES (?)').run('pc-offline-note');

      const baseManifest = sampleManifest('1'.repeat(64));
      const fallback: FallbackRuntime = {
        version: 1,
        since: 1_700_000_060_000,
        replicaFolder: '20261208T100000000Z',
        replicaAt: 1_700_000_000_000,
        manifest: baseManifest,
        returnToUrl: 'http://primary.test:4180',
        tokenPath,
        normalDbPath,
      };

      // 1. Offline primary
      await writeFile(fallbackFilePath(normalDbPath), '{}');
      let exits = 0;
      const offlineWatcher = createFallbackReturnWatcher({
        fallback,
        replicaDir: join(dir, 'no-replica'),
        rules: {},
        backupRoot: join(dir, 'backups'),
        sources: () => [{ relPath: 'hub.db', filePath: null, db: fallbackDb }],
        fetchFn: async () => {
          throw new Error('ECONNREFUSED');
        },
        onExit: () => {
          exits += 1;
        },
      });
      assert.equal(await offlineWatcher.checkNow(), 'offline');
      assert.equal(exits, 0);
      assert.equal(existsSync(fallbackFilePath(normalDbPath)), true);
      await offlineWatcher.close();

      // 2. Unchanged primary -> push restore archive
      const extractDir = join(dir, 'extracted');
      let postedAuth: string | undefined;
      let postedBase: string | null = null;
      let restoreCalls = 0;
      const pushWatcher = createFallbackReturnWatcher({
        fallback,
        replicaDir: join(dir, 'no-replica'),
        rules: {},
        backupRoot: join(dir, 'backups'),
        sources: () => [{ relPath: 'hub.db', filePath: null, db: fallbackDb }],
        fetchFn: async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/node/backup/manifest')) {
            return Response.json(baseManifest);
          }
          if (url.endsWith('/node/backup/restore')) {
            restoreCalls += 1;
            postedAuth = new Headers(init?.headers).get('authorization') ?? undefined;
            postedBase = new Headers(init?.headers).get('x-hub-merge-base');
            const body = init?.body;
            assert.ok(body instanceof Uint8Array);
            await extractReplicaArchive(Readable.from([Buffer.from(body)]), extractDir);
            return Response.json({ ok: true });
          }
          return new Response(null, { status: 404 });
        },
        onExit: () => {
          exits += 1;
        },
      });
      assert.equal(await pushWatcher.checkNow(), 'restored');
      assert.equal(restoreCalls, 1);
      assert.equal(postedAuth, 'Bearer secret-node-token');
      assert.equal(postedBase, manifestDigest(baseManifest));
      assert.equal(exits, 1);
      assert.equal(existsSync(fallbackFilePath(normalDbPath)), false);
      const restoredDb = new DatabaseSync(join(extractDir, 'hub.db'), { readOnly: true });
      assert.equal(restoredDb.prepare('SELECT text FROM items').get()?.text, 'pc-offline-note');
      restoredDb.close();
      await pushWatcher.close();

      // 3. Diverged primary with no kept replica to merge from -> preserve <date>-fallback, write fallback-notice.json, no restore push
      await writeFile(fallbackFilePath(normalDbPath), '{}');
      let restoreCalledOnDiverge = 0;
      const conflictWatcher = createFallbackReturnWatcher({
        fallback,
        replicaDir: join(dir, 'no-replica'),
        rules: {},
        backupRoot: join(dir, 'backups'),
        sources: () => [{ relPath: 'hub.db', filePath: null, db: fallbackDb }],
        now: () => new Date(Date.UTC(2026, 11, 8, 15, 0, 0)),
        fetchFn: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/node/backup/manifest')) {
            return Response.json(sampleManifest('2'.repeat(64)));
          }
          if (url.endsWith('/node/backup/restore')) restoreCalledOnDiverge += 1;
          return new Response(null, { status: 500 });
        },
        onExit: () => {
          exits += 1;
        },
      });
      assert.equal(await conflictWatcher.checkNow(), 'both-wrote');
      assert.equal(restoreCalledOnDiverge, 0);
      assert.equal(exits, 2);
      assert.equal(existsSync(fallbackFilePath(normalDbPath)), false);
      const savedCopyDb = new DatabaseSync(join(dir, 'backups', '2026-12-08-fallback', 'hub.db'), { readOnly: true });
      assert.equal(savedCopyDb.prepare('SELECT text FROM items').get()?.text, 'pc-offline-note');
      savedCopyDb.close();
      const notice = JSON.parse(await readFile(fallbackNoticeFilePath(normalDbPath), 'utf8'));
      assert.equal(notice.backupDate, '2026-12-08');
      assert.equal(notice.backupFolder, '2026-12-08-fallback');
      await conflictWatcher.close();
    } finally {
      fallbackDb.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('a server that answers but refuses the link never sends the PC to its copy; a dead one still does', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-fallback-refused-'));
  try {
    const dbPath = join(dir, 'hub.db');
    let entered = 0;
    let refused = 0;
    let answers = true;
    const watcher = createFallbackEnterWatcher({
      dbPath,
      afterMs: 10,
      latestReplica: async () => ({ folderName: '20261208T100000000Z', at: 1, manifest: sampleManifest() }),
      primaryAnswers: async () => answers,
      onRefused: () => {
        refused += 1;
      },
      onEnter: () => {
        entered += 1;
      },
    });
    watcher.notifyConnected(false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(entered, 0);
    assert.equal(existsSync(fallbackFilePath(dbPath)), false);
    // Checked again and again, said once.
    assert.equal(refused, 1);
    answers = false;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(entered, 1);
    await watcher.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('primaryIsUp accepts only the refusal Hub gives to a request with no token', async () => {
  const answer = (status: number) => () => Promise.resolve(new Response(null, { status }));
  assert.equal(await primaryIsUp('http://primary.test:4180', answer(403)), true);
  for (const status of [200, 302, 404, 502]) {
    assert.equal(await primaryIsUp('http://primary.test:4180', answer(status)), false, String(status));
  }
  assert.equal(await primaryIsUp('http://primary.test:4180', () => Promise.reject(new Error('ECONNREFUSED'))), false);
});

void test('in fallback a refused token is told apart from an offline server, and said once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-fallback-token-'));
  try {
    const tokenPath = join(dir, 'node.token');
    await writeFile(tokenPath, 'expired-token\n', { mode: 0o600 });
    let refused = 0;
    const watcher = createFallbackReturnWatcher({
      fallback: {
        version: 1,
        since: 1,
        replicaFolder: '20261208T100000000Z',
        replicaAt: 1,
        manifest: sampleManifest(),
        returnToUrl: 'http://primary.test:4180',
        tokenPath,
        normalDbPath: join(dir, 'hub.db'),
      },
      replicaDir: join(dir, 'no-replica'),
      rules: {},
      backupRoot: join(dir, 'backups'),
      sources: () => [],
      fetchFn: () => Promise.resolve(new Response(null, { status: 403 })),
      onRefused: () => {
        refused += 1;
      },
      onExit: () => assert.fail('must stay in fallback'),
    });
    assert.equal(await watcher.checkNow(), 'refused');
    assert.equal(await watcher.checkNow(), 'refused');
    assert.equal(refused, 1);
    await watcher.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
