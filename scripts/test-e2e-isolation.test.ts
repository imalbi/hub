import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listedTests, ranTests } from './test-e2e-isolation.ts';

void test('listedTests splits the pairing setup from the tests and drops the rest of the listing', () => {
  const setup = '[setup] › pair.setup.ts:5:1 › pair the deck';
  const desk = '[desk] › notes.spec.ts:23:3 › a note › is kept';
  const deck = '[desk-system] › desk.spec.ts:9:1 › Sistema';
  const output = `Listing tests:\n  ${setup}\n  ${desk}\n  ${deck}\nTotal: 3 tests in 3 files\n`;
  assert.deepEqual(listedTests(output), { setup: [setup], tests: [desk, deck] });
});

void test('ranTests counts passed and skipped, so a run that matched nothing or failed does not look complete', () => {
  assert.equal(ranTests('  ✓  1 [desk] › a.spec.ts:1:1 › shows 3 passed\n\n  2 passed (1.2s)\n'), 2);
  assert.equal(ranTests('  1 skipped\n  1 passed (1.2s)\n'), 2);
  assert.equal(ranTests('  1 failed\n    [desk] › a.spec.ts:1:1 › x\n  1 passed (1.2s)\n'), 1);
  assert.equal(ranTests(''), 0);
});
