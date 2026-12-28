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
  assert.equal(row.request?.startsWith('[redacted]'), true);
  assert.equal(row.question, '[redacted]');
  assert.equal(row.reply, '[redacted]');
  assert.ok((row.outcome?.length ?? 0) <= 6000);
  assert.equal(row.unknownTools.length, 3);
  assert.equal(row.unknownTools[0], '[redacted]');
  assert.ok(row.unknownTools.every((name) => name.length <= 100));
  assert.equal(JSON.stringify(row).includes(secret), false);
  assert.equal(JSON.stringify(row).includes(privatePath), false);
});

void test('history masks only the private part of a reply, so a found mail still reads', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const history = createAssistantHistory(db, { warn: () => {} });
  const address = ['careers', 'acme-hiring.it'].join('@');
  const turn = history.begin('text', 'cerca nelle inviate');
  turn.update({ reply: `Ho trovato "Re: candidatura", inviata a ${address} il 3 dicembre.` });
  const [row] = db.select().from(assistantTurns).all();
  assert.equal(row?.reply, 'Ho trovato "Re: candidatura", inviata a [redacted] il 3 dicembre.');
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

void test('an external caller keeps its own conversation: resuming it or restarting never makes it the active one', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const history = createAssistantHistory(db, { warn: () => {} });
  const desk = history.currentConversationId();
  history.begin('text', 'dal desk', desk).finish();

  const key = history.conversationKey('script-1', true);
  assert.notEqual(key, 'script-1');
  assert.equal(history.conversationKey('script-1', false), 'script-1');
  const external = history.begin('text', 'da uno script', key);
  external.update({ status: 'clarification', question: 'Quale?' });
  external.finish();
  history.resume(external.id, 'da uno script', 'Quale?', 'questa').finish();
  assert.equal(history.currentConversationId(), desk);

  // Rows written before the marker existed: the probe script named its conversations `probe-...`.
  history.begin('text', 'vecchia sonda', 'probe-1797014117443-0').finish();
  assert.equal(createAssistantHistory(db, { warn: () => {} }).currentConversationId(), desk);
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

void test('conversations track turns per conversationId and filter non-context turns', () => {
  let tick = 1000;
  const history = createAssistantHistory(openDb(':memory:'), { warn: () => {} }, () => (tick += 100));
  const initialId = history.currentConversationId();
  assert.ok(initialId.length > 0);
  assert.equal(history.currentConversationId(), initialId);

  const conv1 = history.newConversation().conversationId;
  assert.notEqual(conv1, initialId);
  assert.equal(history.currentConversationId(), conv1);

  const bearerSecret = ['Bearer ', 'ghp_', '1234567890abcdef'].join('');
  const apiKeySecret = ['sk-', '1234567890abcdefghij'].join('');
  const t1 = history.begin('text', bearerSecret, conv1);
  t1.update({ status: 'success', outcome: `First answer ${apiKeySecret}` });
  t1.finish();

  const running = history.begin('text', 'still running', conv1);
  assert.ok(running.id);

  const unavailable = history.begin('text', 'pc off request', conv1);
  unavailable.update({ status: 'model_unavailable', outcome: 'Modello non disponibile' });
  unavailable.finish();

  const t2 = history.begin('text', 'second question', conv1);
  t2.update({ status: 'no_action', outcome: 'Second answer' });
  t2.finish();

  const conv2 = history.newConversation().conversationId;
  const other = history.begin('text', 'other conversation', conv2);
  other.update({ status: 'success', outcome: 'Other answer' });
  other.finish();

  const turnsConv1 = history.conversationTurns(conv1);
  assert.equal(turnsConv1.length, 4);
  assert.deepEqual(
    turnsConv1.map((t) => t.id),
    [t1.id, running.id, unavailable.id, t2.id],
  );

  // Excludes t2 (current turn), running, model_unavailable, and other conversation; masks secrets.
  const ctx = history.recentContextTurns(conv1, t2.id, 6);
  assert.equal(ctx.length, 1);
  assert.equal(ctx[0]?.request.includes('1234567890abcdef'), false);
  assert.equal(ctx[0]?.outcome.includes(apiKeySecret), false);

  // Limits to newest N in ascending order.
  for (let i = 0; i < 7; i += 1) {
    const t = history.begin('text', `q${i}`, conv2);
    t.update({ status: 'success', outcome: `a${i}` });
    t.finish();
  }
  const latest = history.recentContextTurns(conv2, null, 6);
  assert.deepEqual(
    latest.map((item) => item.request),
    ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'],
  );
});

void test('a turn sent with a stale conversationId does not take the current conversation back', () => {
  const history = createAssistantHistory(openDb(':memory:'), { warn: () => {} });
  const old = history.currentConversationId();
  const fresh = history.newConversation().conversationId;
  // A desk tab still holding the old id after the phone started a new conversation.
  history.begin('text', 'late palette turn', old).finish();
  assert.equal(history.currentConversationId(), fresh);
});

void test('A4: answered turns remain part of the next turn context', () => {
  let tick = 1000;
  const history = createAssistantHistory(openDb(':memory:'), { warn: () => {} }, () => (tick += 100));
  const convId = history.newConversation().conversationId;

  const answered = history.begin('text', 'ciao Hub', convId);
  answered.update({ status: 'answered', outcome: 'Ciao, dimmi pure.' });
  answered.finish();

  const next = history.begin('text', 'che ore sono?', convId);
  const context = history.recentContextTurns(convId, next.id, 6);
  assert.deepEqual(context, [
    { id: answered.id, startedAt: new Date(1300), request: 'ciao Hub', outcome: 'Ciao, dimmi pure.' },
  ]);
});

void test('A4: follow-ups are bounded and masked one per line, and a single stored reply stays as it was', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const history = createAssistantHistory(db, { warn: () => {} });
  const address = ['careers', 'acme-hiring.it'].join('@');
  const long = 'Rileggi la nota di domani sulla riunione del gruppo';
  history.begin('text', 'uno').update({ followUp: 'E domani cosa ho?' });
  history.begin('text', 'tre').update({ followUp: `${long}\nScrivi a ${address}\n${long}` });
  const rows = db.select().from(assistantTurns).all();
  assert.equal(rows[0]?.followUp, 'E domani cosa ho?');
  assert.equal(rows[1]?.followUp, `${long}\nScrivi a [redacted]\n${long}`);
});
