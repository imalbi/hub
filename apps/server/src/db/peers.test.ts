import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase, openDb } from './index.ts';
import { devices, peers } from './schema.ts';

const coreMigrations = fileURLToPath(new URL('../../drizzle', import.meta.url));

function peerRow(nodeId: string, tokenHash: string) {
  const now = new Date('2026-12-07T10:00:00Z');
  return { nodeId, name: 'PC', role: 'secondary', tokenHash, createdAt: now, expiresAt: now, lastSeenAt: now };
}

void test('A2: peers table has exactly the planned columns', () => {
  const db = openDb(':memory:');
  const columns = db.$client
    .prepare("SELECT name FROM pragma_table_info('peers') ORDER BY cid")
    .all()
    .map((row) => row.name);
  assert.deepEqual(columns, [
    'id',
    'node_id',
    'name',
    'role',
    'token_hash',
    'created_at',
    'expires_at',
    'last_seen_at',
    'last_seen_ip',
    'last_manifest_json',
  ]);
  db.$client.close();
});

void test('A2: node_id and token_hash are unique', async () => {
  const db = openDb(':memory:');
  await db.insert(peers).values(peerRow('pc-main', 'hash-a'));
  await assert.rejects(db.insert(peers).values(peerRow('pc-main', 'hash-b')));
  await assert.rejects(db.insert(peers).values(peerRow('pc-other', 'hash-a')));
  const rows = await db.select().from(peers);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.lastSeenIp, null);
  assert.equal(rows[0]?.lastManifestJson, null);
  db.$client.close();
});

void test('A2: a pre-178 database gains peers and keeps its devices', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-peers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const old = join(root, 'drizzle');
  await cp(coreMigrations, old, { recursive: true });
  const names = (await readdir(old)).toSorted();
  const fromPeersOnward = names.filter((name) => name > '20261204153809_puzzling_smasher');
  assert.ok(fromPeersOnward.length > 0, 'the peers migration is newer than 177');
  for (const name of fromPeersOnward) await rm(join(old, name), { recursive: true });
  const path = join(root, 'hub.db');
  const before = openDatabase(path, old);
  const now = new Date('2026-12-01T10:00:00Z');
  // Raw SQL: the Drizzle schema already has columns this old database lacks.
  before.$client
    .prepare('INSERT INTO devices (name, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?)')
    .run('iPhone', 'device-hash', now.getTime(), now.getTime());
  before.$client.close();
  const raw = new DatabaseSync(path);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'peers'").get()?.n, 0);
  raw.close();
  const after = openDatabase(path, coreMigrations);
  t.after(() => after.$client.close());
  assert.equal((await after.select().from(devices)).length, 1);
  assert.equal((await after.select().from(peers)).length, 0);
});
