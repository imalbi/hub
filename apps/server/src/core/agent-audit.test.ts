import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../db/index.ts';
import { agentCalls } from '../db/schema.ts';
import { recordAgentCall } from './agent-audit.ts';

void test('audit masks token values and keeps the last 500 calls', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  for (let index = 0; index < 501; index++)
    await recordAgentCall(db, {
      agentId: 1,
      name: 'Test',
      action: 'test',
      input: { token: 'abcdefghijklmnopqrstuvwxyz1234567890', index }, // guard-private: allow synthetic test token
      result: { ok: true },
      durationMs: 1,
    });
  const rows = await db.select().from(agentCalls).orderBy(agentCalls.id);
  assert.equal(rows.length, 500);
  assert.equal(rows[0]?.id, 2);
  assert.equal(rows[0]?.input.includes('abcdefghijklmnopqrstuvwxyz1234567890'), false);
  assert.equal(JSON.parse(rows[0]?.input ?? '{}').token, 'ab***');
});

void test('an audit value cannot suppress masking with a guard allow comment', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const value = ['/home', 'example', 'private'].join('/') + ' // guard-private: allow example';
  await recordAgentCall(db, {
    agentId: 1,
    name: 'Test',
    action: 'test',
    input: { text: value },
    result: null,
    durationMs: 0,
  });
  const [row] = await db.select().from(agentCalls);
  assert.equal(row?.input.includes(value), false);
});

void test('a large result is stored as its first 2 KB and its full length', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const result = { rows: 'x'.repeat(10_000) };
  const full = JSON.stringify(result).length;
  await recordAgentCall(db, { agentId: 1, name: 'Test', action: 'test', input: {}, result, durationMs: 0 });
  const [row] = await db.select().from(agentCalls);
  assert.ok(row);
  assert.ok(row.result.length < 2048 + 40);
  assert.ok(row.result.endsWith(`[truncated, ${full} chars]`));
  await recordAgentCall(db, {
    agentId: 1,
    name: 'Test',
    action: 'test',
    input: {},
    result: { ok: true },
    durationMs: 0,
  });
  assert.equal((await db.select().from(agentCalls)).at(-1)?.result, '{"ok":true}');
});

void test('audit prunes rows older than 30 days on write while keeping recent ones', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const now = Date.now();
  await db.insert(agentCalls).values([
    {
      agentId: 1,
      name: 'Old',
      action: 'old',
      input: '{}',
      result: '{}',
      durationMs: 0,
      createdAt: new Date(now - 31 * 86_400_000),
    },
    {
      agentId: 1,
      name: 'Recent',
      action: 'recent',
      input: '{}',
      result: '{}',
      durationMs: 0,
      createdAt: new Date(now - 29 * 86_400_000),
    },
  ]);
  await recordAgentCall(db, {
    agentId: 1,
    name: 'New',
    action: 'new',
    input: {},
    result: { ok: true },
    durationMs: 0,
  });
  const rows = await db.select().from(agentCalls).orderBy(agentCalls.id);
  assert.deepEqual(
    rows.map((row) => row.action),
    ['recent', 'new'],
  );
});
