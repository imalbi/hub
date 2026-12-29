import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCError } from '@trpc/server';
import { createConfirmations } from './confirmations.ts';

void test('PC-only requests stay hidden from devices and require a PC subscriber', async (t) => {
  const pending = createConfirmations();
  const device = { kind: 'device', deviceId: 1, expiresAt: Date.now() + 10000, scope: 'deck' } as const;
  const ownerDesk = { kind: 'device', deviceId: 2, expiresAt: Date.now() + 10000, scope: 'owner-desk' } as const;
  let deviceIds: string[] = [];
  let ownerIds: string[] = [];
  let calls = 0;
  t.after(pending.subscribe((items) => (deviceIds = items.map((item) => item.id)), device));
  const request = {
    agentId: 0,
    name: 'Extractor',
    action: 'notes.add',
    input: { text: 'Private fixture' },
    deviceForbidden: true,
    run: async () => ++calls,
  };
  assert.equal(pending.request(request), null);
  t.after(pending.subscribe((items) => (ownerIds = items.map((item) => item.id))));
  const id = pending.request(request);
  assert.ok(id);
  assert.deepEqual(ownerIds, [id]);
  assert.deepEqual(deviceIds, []);
  await assert.rejects(pending.confirm(id, device), { code: 'FORBIDDEN' });
  assert.throws(() => pending.deny(id, device), { code: 'FORBIDDEN' });
  assert.equal(calls, 0);
  await pending.confirm(id, { kind: 'loopback' });
  assert.equal(calls, 1);

  let ownerDeskIds: string[] = [];
  t.after(pending.subscribe((items) => (ownerDeskIds = items.map((item) => item.id)), ownerDesk));
  const id2 = pending.request(request);
  assert.ok(id2);
  assert.deepEqual(ownerDeskIds, [id2]);
  assert.deepEqual(deviceIds, []);
  await pending.confirm(id2, ownerDesk);
  assert.equal(calls, 2);
});

void test('confirmation runs once; denial and expiry do not run it', async () => {
  let now = 0;
  let calls = 0;
  const pending = createConfirmations(() => now);
  assert.equal(
    pending.request({ agentId: 1, name: 'Agent', action: 'test', input: {}, run: async () => ++calls }),
    null,
  );
  const unsubscribe = pending.subscribe(() => {});
  const create = () =>
    pending.request({ agentId: 1, name: 'Agent', action: 'test', input: {}, run: async () => ++calls });
  const first = create();
  assert.ok(first);
  await pending.confirm(first, { kind: 'loopback' });
  await assert.rejects(pending.confirm(first, { kind: 'loopback' }));
  assert.equal(calls, 1);
  assert.deepEqual(pending.status(first, 1), { state: 'confirmed', result: 1 });
  const second = create();
  assert.ok(second);
  pending.deny(second);
  assert.deepEqual(pending.status(second, 1), { state: 'denied' });
  const third = create();
  assert.ok(third);
  now = 120_001;
  assert.deepEqual(pending.status(third, 1), { state: 'expired' });
  await assert.rejects(pending.confirm(third, { kind: 'loopback' }));
  assert.equal(calls, 1);
  unsubscribe();
});

void test('finished entries are deleted after 10 minutes and status still answers as expired', async () => {
  let now = 0;
  const pending = createConfirmations(() => now);
  const unsubscribe = pending.subscribe(() => {});
  const create = () =>
    pending.request({ agentId: 1, name: 'Agent', action: 'test', input: {}, run: async () => 'done' });
  const done = create();
  const denied = create();
  const lapsed = create();
  assert.ok(done && denied && lapsed);
  await pending.confirm(done, { kind: 'loopback' });
  pending.deny(denied);
  now = 120_001; // `lapsed` expires here
  assert.deepEqual(pending.status(lapsed, 1), { state: 'expired' });
  now += 10 * 60_000 + 1;
  const fresh = create(); // any request sweeps the old terminal entries
  assert.ok(fresh);
  for (const id of [done, denied, lapsed]) assert.deepEqual(pending.status(id, 1), { state: 'expired' });
  assert.throws(() => pending.status(fresh, 2), { code: 'NOT_FOUND' });
  unsubscribe();
});

void test('a proposal runs with the edited input after validation; a bad edit leaves it pending', async (t) => {
  const pending = createConfirmations();
  t.after(pending.subscribe(() => {}));
  const seen: unknown[] = [];
  const request = (proposal: boolean) =>
    pending.request({
      agentId: 0,
      name: 'assistente',
      action: 'calendar.add',
      label: 'Aggiungi evento',
      input: { title: 'Colloquio', day: '2026-12-14', start: '11:15' },
      proposal,
      validate: async (edited) => {
        if (typeof edited !== 'object' || edited === null || !('start' in edited) || edited.start === 'bad')
          throw new Error('bad');
      },
      run: async (edited) => {
        seen.push(edited);
        return 'ok';
      },
    });
  const id = request(true);
  assert.ok(id);
  await assert.rejects(pending.confirm(id, { kind: 'loopback' }, { start: 'bad' }), { code: 'BAD_REQUEST' });
  assert.equal(seen.length, 0);
  const outcome = await pending.confirm(
    id,
    { kind: 'loopback' },
    { title: 'Colloquio', day: '2026-12-14', start: '12:00' },
  );
  assert.equal(outcome, 'ok');
  assert.deepEqual(seen, [{ title: 'Colloquio', day: '2026-12-14', start: '12:00' }]);
  assert.deepEqual(pending.status(id, 0), { state: 'confirmed', result: 'ok' });

  // Only a proposal takes an edit: a danger confirmation runs exactly what was asked.
  const plain = request(false);
  assert.ok(plain);
  await assert.rejects(pending.confirm(plain, { kind: 'loopback' }, { start: '12:00' }), { code: 'BAD_REQUEST' });
  await pending.confirm(plain, { kind: 'loopback' });
  assert.deepEqual(seen.at(-1), undefined);
});

void test('a proposal refused for a conflict says so, and can still be put away', async () => {
  const confirmations = createConfirmations();
  const shown: number[] = [];
  confirmations.subscribe((items) => shown.push(items.length));
  const run = async () => {
    throw new TRPCError({ code: 'CONFLICT', message: 'Already there' });
  };
  const id =
    confirmations.request({ agentId: 0, name: 'Hub', action: 'demo.add', input: {}, proposal: true, run }) ?? '';
  await assert.rejects(confirmations.confirm(id, { kind: 'loopback' }), { code: 'CONFLICT' });
  // Never off the list in between: the card would be drawn anew and lose what it says, or the owner's edits.
  assert.ok(shown.slice(1).every((count) => count === 1));
  confirmations.deny(id);
  assert.equal(confirmations.status(id, 0).state, 'denied');
});

void test('a proposal that fails on save can be saved again; a confirmation that fails is over', async () => {
  const confirmations = createConfirmations();
  confirmations.subscribe(() => {});
  let attempts = 0;
  const run = async () => {
    attempts += 1;
    if (attempts % 2 === 1) throw new Error('busy');
  };
  const request = { agentId: 1, name: 'Hub', action: 'calendar.addShifts', input: {}, run };
  const proposal = confirmations.request({ ...request, proposal: true }) ?? '';
  await assert.rejects(confirmations.confirm(proposal, { kind: 'loopback' }), { code: 'BAD_REQUEST' });
  await confirmations.confirm(proposal, { kind: 'loopback' });
  assert.equal(attempts, 2);

  const danger = confirmations.request(request) ?? '';
  await confirmations.confirm(danger, { kind: 'loopback' });
  await assert.rejects(confirmations.confirm(danger, { kind: 'loopback' }), { code: 'PRECONDITION_FAILED' });
});
