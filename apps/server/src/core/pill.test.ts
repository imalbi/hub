import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPill, type Pill } from './pill.ts';

const pill: Pill = { id: 'prova:1', icon: 'timer', text: 'Prova', endsAtMs: 100_000, totalMs: 60_000, actions: [] };

void test('the end moves to the clock of the PC that shows it', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 53_000 });
  const desk = createPill({ role: 'secondary', send: () => assert.fail('a PC sends nothing') });
  desk.receive({ pill, sentAtMs: 50_000 });
  assert.equal(desk.state()?.endsAtMs, 103_000);
  desk.receive({ pill: null, sentAtMs: 50_000 });
  assert.equal(desk.state(), null);
});

void test('a subscriber gets the current pill, then each change', async () => {
  const desk = createPill({ role: 'standalone', send: () => assert.fail('nobody to send to') });
  const values = desk.subscribe()[Symbol.asyncIterator]();
  assert.equal((await values.next()).value, null);
  const next = values.next();
  desk.show(pill);
  assert.deepEqual((await next).value, pill);
  await values.return(undefined);
});
