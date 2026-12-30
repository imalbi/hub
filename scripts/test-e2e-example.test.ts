import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function listed(env: Record<string, string>) {
  const output = execFileSync('node_modules/.bin/playwright', ['test', '--list', '--reporter=list'], {
    cwd: fileURLToPath(new URL('../apps/e2e', import.meta.url)),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  // `  [desk] › notes.spec.ts:12:1 › title @tag`: the same test in both passes differs in nothing else.
  return new Set(
    output
      .split('\n')
      .filter((line) => line.includes(' › ') && !line.includes('[setup]'))
      .map((line) => line.trim()),
  );
}

void test('a test the public pass does not have is tagged for the example pass', () => {
  const everything = listed({ HUB_EXAMPLE_MODULES: '1', HUB_E2E_EXAMPLE_ALL: '1' });
  const example = listed({ HUB_EXAMPLE_MODULES: '1' });
  const both = new Set([...listed({ HUB_EXAMPLE_MODULES: '0' }), ...example]);
  assert.ok(example.size > 0 && example.size < everything.size);
  assert.deepEqual(
    [...everything].filter((line) => !both.has(line) && !line.startsWith('[desk-system]')),
    [],
  );
});
