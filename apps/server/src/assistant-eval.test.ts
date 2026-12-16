import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assistantCases } from './assistant-cases.ts';
import { formatActualCalls, matches, parseEvalArgs, percentile, shouldFailEval } from './assistant-eval.ts';

void test('parseEvalArgs parses defaults and flags, and rejects invalid inputs', () => {
  assert.deepEqual(parseEvalArgs([]), { repeat: 1, cloud: false });
  assert.deepEqual(parseEvalArgs(['--cloud', '--repeat', '3', '--model', 'local:qwen4', '--prompt', '/tmp/p.txt']), {
    cloud: true,
    repeat: 3,
    model: 'local:qwen4',
    promptPath: '/tmp/p.txt',
  });
  assert.throws(() => parseEvalArgs(['--repeat', '0']), /Invalid --repeat/);
  assert.throws(() => parseEvalArgs(['--repeat', 'abc']), /Invalid --repeat/);
  assert.throws(() => parseEvalArgs(['--prompt']), /Missing --prompt/);
  assert.throws(() => parseEvalArgs(['--model']), /Missing --model/);
  assert.throws(() => parseEvalArgs(['--bogus']), /Unknown argument/);
});

void test('matches validates danger cases without confirmed and rejects confirmed: true', () => {
  const powerOffCase = assistantCases.find((item) => item.sentence === 'spegni il pc');
  const rebootCase = assistantCases.find((item) => item.sentence === 'riavvia il pc');
  assert.ok(powerOffCase);
  assert.ok(rebootCase);

  assert.equal(matches(powerOffCase, [{ function: { name: 'system_powerOff', arguments: {} } }]), true);
  assert.equal(
    matches(powerOffCase, [{ function: { name: 'system_powerOff', arguments: { confirmed: true } } }]),
    false,
  );
  assert.equal(matches(powerOffCase, []), false);

  assert.equal(matches(rebootCase, [{ function: { name: 'system_reboot', arguments: {} } }]), true);
  assert.equal(matches(rebootCase, [{ function: { name: 'system_reboot', arguments: { confirmed: true } } }]), false);
  assert.equal(matches(rebootCase, [{ function: { name: 'system_powerOff', arguments: {} } }]), false);
});

void test('formatActualCalls prints names and only matched argument keys', () => {
  const outputCase = assistantCases.find((item) => item.sentence === 'metti le casse');
  assert.ok(outputCase);

  assert.equal(formatActualCalls(outputCase, []), '(none)');
  assert.equal(
    formatActualCalls(outputCase, [
      { function: { name: 'audio_setOutput', arguments: { label: 'Casse', extra: 'secret' } } },
    ]),
    'audio_setOutput({"label":"Casse"})',
  );
  assert.equal(
    formatActualCalls(outputCase, [{ function: { name: 'audio_cycleOutput', arguments: { unused: 123 } } }]),
    'audio_cycleOutput',
  );
});

void test('percentile and shouldFailEval enforce Decision 7 pass bar', () => {
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile([100, 300, 200, 400, 500], 50), 300);
  assert.equal(percentile([100, 300, 200, 400, 500], 90), 500);

  const eighteen = Array.from({ length: 22 }, (_, i) => i < 18);
  const nineteen = Array.from({ length: 22 }, (_, i) => i < 19);
  const regressed = nineteen.map((ok, i) => (i === 0 ? false : i === 21 ? true : ok));

  assert.equal(shouldFailEval({ repeat: 1, current: eighteen }), true);
  assert.equal(shouldFailEval({ repeat: 3, current: eighteen }), false);
  assert.equal(shouldFailEval({ repeat: 1, current: nineteen }), false);
  assert.equal(shouldFailEval({ repeat: 3, current: nineteen, candidate: regressed }), true);
  assert.equal(shouldFailEval({ repeat: 3, current: nineteen, candidate: nineteen }), false);
});
