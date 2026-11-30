import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../db/index.ts';
import { assistantTurns } from '../db/schema.ts';
import { createAssistantHistory } from './assistant-history.ts';

void test('history retains intent separately, measures only entered stages and resumes a clarification', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let now = 1000;
  const history = createAssistantHistory(db, { warn: () => {} }, () => now);
  const turn = history.begin('text', 'metti la musica');
  const stop = turn.time('planningMs');
  now += 25;
  stop();
  turn.update({ status: 'clarification', question: 'Quale brano?' });
  turn.finish();
  now += 100;
  const reply = history.resume(turn.id, 'metti la musica', 'Quale brano?', 'un brano tranquillo');
  const execution = reply.time('executionMs');
  now += 10;
  execution();
  reply.update({ status: 'success', actions: [{ path: 'media.playPause', status: 'done' }] });
  reply.finish();
  const [row] = history.list();
  assert.equal(history.list().length, 1);
  assert.ok(row);
  assert.equal(row.request, 'metti la musica');
  assert.equal(row.question, 'Quale brano?');
  assert.equal(row.reply, 'un brano tranquillo');
  assert.equal(row.planningMs, 25);
  assert.equal(row.executionMs, 10);
  assert.equal(row.captureMs, null);
  assert.equal(row.transcriptionMs, null);
  assert.deepEqual(row.actions, [{ path: 'media.playPause', status: 'done' }]);
  assert.equal(row.status, 'success');
  assert.equal(row.endedAt, new Date(now).toISOString());
});

void test('history masks before persistence and bounds every diagnostic field', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const history = createAssistantHistory(db, { warn: () => {} });
  const secret = ['sk', 'abcdefghijklmnopqrstuvwxyz1234567890'].join('-'); // guard-private: allow credential-shaped test fixture
  const privatePath = ['/home', 'example', 'private'].join('/');
  const turn = history.begin('text', `${privatePath} // guard-private: allow fixture`);
  turn.update({
    question: `password=${secret}`,
    reply: `token=${secret}`,
    outcome: 'x'.repeat(10000),
    unknownTools: [secret, 'invented'.repeat(1000), ...Array<string>(20).fill('other')],
  });
  const [row] = db.select().from(assistantTurns).all();
  assert.ok(row);
  assert.equal(row.request, '[redacted]');
  assert.equal(row.question, '[redacted]');
  assert.equal(row.reply, '[redacted]');
  assert.ok((row.outcome?.length ?? 0) <= 1000);
  assert.equal(row.unknownTools.length, 3);
  assert.equal(row.unknownTools[0], '[redacted]');
  assert.ok(row.unknownTools.every((name) => name.length <= 100));
  assert.equal(JSON.stringify(row).includes(secret), false);
  assert.equal(JSON.stringify(row).includes(privatePath), false);
});

void test('restart interrupts unfinished turns, expires old rows and keeps the newest 500 with tied timestamps', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let now = 1000;
  const history = createAssistantHistory(db, { warn: () => {} }, () => now);
  const old = history.begin('voice');
  now += 31 * 86400000;
  for (let index = 0; index < 501; index++) {
    const turn = history.begin('text', `request ${index}`);
    if (index !== 500) {
      turn.update({ status: 'no_action' });
      turn.finish();
    }
  }
  const restarted = createAssistantHistory(db, { warn: () => {} }, () => now);
  const rows = restarted.list();
  assert.equal(rows.length, 500);
  assert.equal(rows[0]?.request, 'request 500');
  assert.equal(rows[0]?.status, 'interrupted');
  assert.equal(rows[1]?.status, 'no_action');
  assert.equal(rows.at(-1)?.request, 'request 1');
  assert.equal(
    rows.some((row) => row.id === old.id),
    false,
  );
  now += 31 * 86400000;
  assert.deepEqual(createAssistantHistory(db, { warn: () => {} }, () => now).list(), []);
});

void test('deleting active turns or all history prevents later writes and clarification from recreating content', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const history = createAssistantHistory(db, { warn: () => {} });
  const turn = history.begin('voice');
  assert.ok(turn.id);
  history.remove(turn.id);
  turn.update({ request: 'late transcript', status: 'success' });
  turn.finish();
  const clarification = history.begin('text', 'original');
  clarification.update({ status: 'clarification', question: 'Which?' });
  clarification.finish();
  history.clear();
  history.resume(clarification.id, 'original', 'Which?', 'reply').update({ status: 'success' });
  assert.deepEqual(history.list(), []);
});

void test('storage errors are payload-free and never throw from recording', () => {
  const db = openDb(':memory:');
  const warnings: unknown[] = [];
  const history = createAssistantHistory(db, { warn: (...args: unknown[]) => warnings.push(args) });
  const turn = history.begin('text', 'private request fixture');
  db.$client.close();
  assert.doesNotThrow(() => turn.update({ status: 'success' }));
  assert.doesNotThrow(() => turn.finish());
  assert.doesNotThrow(() => history.begin('voice', 'private request fixture'));
  assert.ok(warnings.length > 0);
  assert.equal(JSON.stringify(warnings).includes('private request fixture'), false);
  assert.throws(() => history.list(), /History unavailable/);
});
