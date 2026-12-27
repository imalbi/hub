import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { startNodePairFixture } from '../testing/node-pair-fixture.ts';
import { recordOffsite } from './offsite.ts';
import { extractReplicaArchive } from './replica-archive.ts';

process.env.NODE_ENV = 'test';

const backupStateSchema = z.object({
  status: z.string(),
  replica: z
    .object({
      at: z.number().nullable(),
      copies: z.number(),
    })
    .optional(),
  offsite: z.number().nullable().optional(),
});

const codeSchema = z.object({ code: z.string() });
const tokenSchema = z.object({ token: z.string() });

void test('replica end-to-end: pull, skip unchanged, update on change, keep 3, and verify auth matrix', async (t) => {
  const pair = await startNodePairFixture(t);

  // Initial state: primary has no replica field; secondary has replica { at: null, copies: 0 }.
  const primaryInitial = backupStateSchema.parse((await pair.primaryCall('GET', 'backup.state')).data);
  assert.equal(primaryInitial.replica, undefined);

  const secInitial = backupStateSchema.parse((await pair.secondaryCall('GET', 'backup.state')).data);
  assert.deepEqual(secInitial.replica, { at: null, copies: 0 });

  // The PC's last copy outside home reaches the server with the next pull.
  assert.equal(primaryInitial.offsite, null);
  const offsiteAt = Date.UTC(2030, 4, 20, 3, 12);
  await recordOffsite(join(pair.dir, 'backups'), offsiteAt);

  // 1st backup.run on secondary pulls replica from primary.
  const run1 = backupStateSchema.parse((await pair.secondaryCall('POST', 'backup.run')).data);
  assert.ok(run1.replica && run1.replica.at !== null && run1.replica.copies === 1);
  const firstAt = run1.replica.at;
  assert.equal(run1.offsite, offsiteAt);
  assert.equal(backupStateSchema.parse((await pair.primaryCall('GET', 'backup.state')).data).offsite, offsiteAt);
  const replicasDir = join(pair.dir, 'backups', 'replicas', 'primary');
  const dirs1 = (await readdir(replicasDir)).toSorted();
  assert.equal(dirs1.length, 1);
  assert.equal(existsSync(join(replicasDir, dirs1[0], 'hub.db')), true);

  // 2nd backup.run with unchanged primary skips pulling a new copy.
  const run2 = backupStateSchema.parse((await pair.secondaryCall('POST', 'backup.run')).data);
  assert.deepEqual(run2.replica, { at: firstAt, copies: 1 });
  assert.equal((await readdir(replicasDir)).length, 1);

  // Mutate primary DB (create an agent) -> next pull creates a 2nd replica containing that agent.
  const agentRes = await pair.primaryCall('POST', 'agents.create', { name: 'replica-probe-agent' });
  assert.equal(agentRes.ok, true);
  const agentToken = tokenSchema.parse(agentRes.data).token;

  const run3 = backupStateSchema.parse((await pair.secondaryCall('POST', 'backup.run')).data);
  assert.ok(run3.replica && run3.replica.at !== null && run3.replica.at > firstAt);
  assert.equal(run3.replica.copies, 2);

  const dirs2 = (await readdir(replicasDir)).toSorted();
  assert.equal(dirs2.length, 2);
  const latestReplicaDb = new DatabaseSync(join(replicasDir, dirs2[1], 'hub.db'), { readOnly: true });
  try {
    const names = latestReplicaDb
      .prepare('SELECT name FROM agents')
      .all()
      .map((row) => String(row.name));
    assert.ok(names.includes('replica-probe-agent'));
  } finally {
    latestReplicaDb.close();
  }

  // Two more mutations -> 4 total pulls, only 3 kept on disk.
  for (const name of ['agent-three', 'agent-four']) {
    const created = await pair.primaryCall('POST', 'agents.create', { name });
    assert.equal(created.ok, true);
    const pulled = backupStateSchema.parse((await pair.secondaryCall('POST', 'backup.run')).data);
    assert.ok(pulled.replica);
  }
  const finalDirs = (await readdir(replicasDir)).toSorted();
  assert.equal(finalDirs.length, 3);
  const secFinal = backupStateSchema.parse((await pair.secondaryCall('GET', 'backup.state')).data);
  assert.equal(secFinal.replica?.copies, 3);

  // Mint deck and owner-desk device tokens on primary for auth matrix testing.
  const deckCode = codeSchema.parse(
    (await pair.primaryCall('POST', 'pairing.createCode', { scope: 'deck' })).data,
  ).code;
  const deckToken = tokenSchema.parse(
    (await pair.primaryCall('POST', 'pairing.redeem', { code: deckCode, deviceName: 'Phone' })).data,
  ).token;

  const ownerCode = codeSchema.parse(
    (await pair.primaryCall('POST', 'pairing.createCode', { scope: 'owner-desk' })).data,
  ).code;
  const ownerToken = tokenSchema.parse(
    (await pair.primaryCall('POST', 'pairing.redeem', { code: ownerCode, deviceName: 'Desk' })).data,
  ).token;

  const nodeToken = (await readFile(join(pair.dir, 'node.token'), 'utf8')).trim();

  // Auth matrix on both primary routes: only valid node token without Origin is allowed.
  for (const path of ['/node/backup/manifest', '/node/backup/latest']) {
    const noToken = await pair.primary.inject({ method: 'GET', url: path });
    assert.equal(noToken.statusCode, 403, `${path} without token must return 403`);

    const withDeck = await pair.primary.inject({
      method: 'GET',
      url: path,
      headers: { authorization: `Bearer ${deckToken}` },
    });
    assert.equal(withDeck.statusCode, 403, `${path} with deck token must return 403`);

    const withOwnerDesk = await pair.primary.inject({
      method: 'GET',
      url: path,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(withOwnerDesk.statusCode, 403, `${path} with owner-desk token must return 403`);

    const withAgent = await pair.primary.inject({
      method: 'GET',
      url: path,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    assert.equal(withAgent.statusCode, 403, `${path} with agent token must return 403`);

    const withOrigin = await pair.primary.inject({
      method: 'GET',
      url: path,
      headers: { authorization: `Bearer ${nodeToken}`, origin: 'http://localhost:5173' },
    });
    assert.equal(withOrigin.statusCode, 403, `${path} with Origin header must return 403`);

    const valid = await pair.primary.inject({
      method: 'GET',
      url: path,
      headers: { authorization: `Bearer ${nodeToken}` },
    });
    assert.equal(valid.statusCode, 200, `${path} with node token must return 200`);
    if (path.endsWith('/latest')) {
      const checkDir = join(pair.dir, 'check-extract');
      const extracted = await extractReplicaArchive(Readable.from(valid.rawPayload), checkDir);
      assert.ok(extracted.manifest.files.some((f) => f.name === 'hub.db'));
    }

    // Secondary does not expose /node/backup/* routes (404).
    const onSecondary = await pair.secondary.inject({
      method: 'GET',
      url: path,
      headers: { authorization: `Bearer ${nodeToken}` },
    });
    assert.equal(onSecondary.statusCode, 404);
  }

  // Standalone server does not expose /node/backup/* routes (404).
  const standalone = buildServer({ dbPath: ':memory:' });
  t.after(() => standalone.close());
  for (const path of ['/node/backup/manifest', '/node/backup/latest']) {
    const res = await standalone.inject({ method: 'GET', url: path });
    assert.equal(res.statusCode, 404);
  }
});
