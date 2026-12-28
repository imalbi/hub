import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../db/index.ts';
import { assistantCheckpoints, assistantCheckpointWrites, pendingProposals } from '../db/schema.ts';
import { createAssistantStateStore } from './assistant-state-store.ts';

void test('checkpoint put, get, list, and thread deletion round-trip', { timeout: 15_000 }, (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const store = createAssistantStateStore(db);

  store.putCheckpoint({
    threadId: 't1',
    checkpointNs: '',
    checkpointId: '001',
    parentCheckpointId: null,
    type: 'json',
    checkpoint: 'YQ==',
    metadataType: 'json',
    metadata: 'e30=',
    createdAt: 1000,
  });
  store.putCheckpoint({
    threadId: 't1',
    checkpointNs: '',
    checkpointId: '002',
    parentCheckpointId: '001',
    type: 'json',
    checkpoint: 'Yg==',
    metadataType: 'json',
    metadata: 'e30=',
    createdAt: 2000,
  });
  store.putCheckpoint({
    threadId: 't2',
    checkpointNs: '',
    checkpointId: '001',
    parentCheckpointId: null,
    type: 'json',
    checkpoint: 'Yw==',
    metadataType: 'json',
    metadata: 'e30=',
    createdAt: 3000,
  });

  // Without checkpointId, returns latest by checkpointId descending.
  assert.equal(store.getCheckpoint('t1', '')?.checkpointId, '002');
  assert.equal(store.getCheckpoint('t1', '', '001')?.checkpoint, 'YQ==');
  assert.equal(store.getCheckpoint('missing', ''), undefined);

  assert.deepEqual(
    store.listCheckpoints('t1', '', { limit: 1 }).map((row) => row.checkpointId),
    ['002'],
  );
  assert.deepEqual(
    store.listCheckpoints('t1', '', { beforeId: '002' }).map((row) => row.checkpointId),
    ['001'],
  );

  // Overwriting same primary key updates in place.
  store.putCheckpoint({
    threadId: 't1',
    checkpointNs: '',
    checkpointId: '002',
    parentCheckpointId: '001',
    type: 'json',
    checkpoint: 'ZDI=',
    metadataType: 'json',
    metadata: 'e30=',
    createdAt: 2500,
  });
  assert.equal(store.getCheckpoint('t1', '', '002')?.checkpoint, 'ZDI=');

  store.putWrites([
    {
      threadId: 't1',
      checkpointNs: '',
      checkpointId: '002',
      taskId: 'task-a',
      idx: 1,
      channel: 'messages',
      taskPath: 'b',
      type: 'json',
      value: 'Mg==',
    },
    {
      threadId: 't1',
      checkpointNs: '',
      checkpointId: '002',
      taskId: 'task-a',
      idx: 0,
      channel: 'messages',
      taskPath: 'a',
      type: 'json',
      value: 'MQ==',
    },
  ]);
  assert.deepEqual(
    store.listWrites('t1', '', '002').map((row) => row.value),
    ['MQ==', 'Mg=='],
  );

  store.deleteThread('t1');
  assert.equal(store.getCheckpoint('t1', ''), undefined);
  assert.deepEqual(store.listWrites('t1', '', '002'), []);
  assert.equal(store.getCheckpoint('t2', '')?.checkpointId, '001');
  assert.equal(db.select().from(assistantCheckpoints).all().length, 1);
  assert.equal(db.select().from(assistantCheckpointWrites).all().length, 0);
});

void test('proposal save, list, claim, release, and shared-thread cleanup', { timeout: 15_000 }, (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const store = createAssistantStateStore(db);

  store.putCheckpoint({
    threadId: 'shared',
    checkpointNs: '',
    checkpointId: '001',
    parentCheckpointId: null,
    type: 'json',
    checkpoint: 'YQ==',
    metadataType: 'json',
    metadata: 'e30=',
    createdAt: 1000,
  });
  store.saveProposal({
    id: 'p1',
    threadId: 'shared',
    agentId: 0,
    name: 'assistente',
    action: 'calendar.add',
    label: 'Aggiungi evento',
    inputJson: '{"title":"Cena"}',
    deviceForbidden: false,
    turnId: 10,
    writer: null,
    expiresAt: 5000,
    status: 'pending',
    createdAt: 1000,
  });
  store.saveProposal({
    id: 'p2',
    threadId: 'shared',
    agentId: 0,
    name: 'assistente',
    action: 'notes.add',
    label: 'Aggiungi nota',
    inputJson: '{"text":"Pane"}',
    deviceForbidden: false,
    turnId: 10,
    writer: null,
    expiresAt: 5000,
    status: 'pending',
    createdAt: 1000,
  });

  assert.deepEqual(
    store.listLiveProposals(4999).map((row) => row.id),
    ['p1', 'p2'],
  );
  assert.deepEqual(store.listLiveProposals(5000), []);
  assert.equal(store.countProposalsForThread('shared'), 2);

  // Atomic claim succeeds once and rejects a second tap.
  assert.equal(store.claimProposal('p1'), true);
  assert.equal(store.claimProposal('p1'), false);
  store.releaseProposal('p1');
  assert.equal(store.claimProposal('p1'), true);

  // Deleting p1 keeps the shared thread checkpoint because p2 still waits.
  store.deleteProposal('p1');
  assert.equal(store.countProposalsForThread('shared'), 1);
  assert.equal(store.getCheckpoint('shared', '')?.checkpointId, '001');

  // Deleting p2 deletes the last proposal and cleans up the thread checkpoints.
  store.deleteProposal('p2');
  assert.equal(store.countProposalsForThread('shared'), 0);
  assert.equal(store.getCheckpoint('shared', ''), undefined);
  assert.equal(db.select().from(pendingProposals).all().length, 0);
});

void test('pruneExpiredProposals removes expired rows and their orphaned checkpoints', { timeout: 15_000 }, (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const store = createAssistantStateStore(db);

  for (const [id, threadId, expiresAt] of [
    ['old', 't-old', 1000],
    ['fresh', 't-fresh', 9000],
  ] as const) {
    store.putCheckpoint({
      threadId,
      checkpointNs: '',
      checkpointId: '001',
      parentCheckpointId: null,
      type: 'json',
      checkpoint: 'YQ==',
      metadataType: 'json',
      metadata: 'e30=',
      createdAt: 100,
    });
    store.putWrites([
      {
        threadId,
        checkpointNs: '',
        checkpointId: '001',
        taskId: 'k',
        idx: 0,
        channel: 'c',
        taskPath: '',
        type: 'json',
        value: 'dg==',
      },
    ]);
    store.saveProposal({
      id,
      threadId,
      agentId: 0,
      name: 'assistente',
      action: 'calendar.add',
      label: 'Aggiungi evento',
      inputJson: '{}',
      deviceForbidden: false,
      turnId: 1,
      writer: null,
      expiresAt,
      status: 'pending',
      createdAt: 100,
    });
  }

  const pruned = store.pruneExpiredProposals(2000);
  assert.deepEqual(pruned.deletedIds, ['old']);
  assert.deepEqual(pruned.deletedThreadIds, ['t-old']);
  assert.equal(store.getCheckpoint('t-old', ''), undefined);
  assert.deepEqual(store.listWrites('t-old', '', '001'), []);
  assert.equal(store.getCheckpoint('t-fresh', '')?.checkpointId, '001');
  assert.equal(store.listWrites('t-fresh', '', '001').length, 1);
  assert.deepEqual(
    db
      .select()
      .from(pendingProposals)
      .all()
      .map((row) => row.id),
    ['fresh'],
  );
});
