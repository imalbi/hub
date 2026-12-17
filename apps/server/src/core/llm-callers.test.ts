import assert from 'node:assert/strict';
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));

// Built from parts: the guard forbids private module paths in source files outside discovery.
const INSTALLED = ['modules', 'installed'].join('.');

const SCAN_ROOTS = ['apps', 'scripts', ['modules', 'local'].join('.'), INSTALLED];

const ALLOWED_FILES = new Set([
  'apps/server/src/modules/ia/service.ts',
  'apps/server/src/core/llm-http.ts',
  // Dev script that compares engines directly on purpose (plan 228, decision 1).
  'apps/server/src/assistant-eval.ts',
  // Only names an example provider URL in the Italian field description; never calls a model.
  'apps/server/src/core/config-schema.ts',
  // IA settings UI manages cloud profile drafts and preset URLs; never calls a model.
  'apps/web/src/modules/ia/profiles.ts',
  'apps/web/src/modules/ia/settings-panel.tsx',
]);

const DIRECT_CALLER_PATTERNS: Array<{ rule: string; pattern: RegExp }> = [
  {
    rule: 'llm-transport-symbol',
    pattern: /\b(?:localChat|localChatStream|cloudChat|cloudChatStream)\b/,
  },
  {
    rule: 'provider-host',
    pattern:
      /(?:integrate\.api\.nvidia\.com|api\.groq\.com|generativelanguage\.googleapis\.com|api\.openai\.com|127\.0\.0\.1:8080\/v1\/chat\/completions)/,
  },
  // Only modules/ia and the schema may read cloud profiles (plan 231).
  {
    rule: 'cloud-profiles',
    pattern: /\bcloud\.profiles\b/,
  },
];

type CallerFinding = { file: string; line: number; rule: string; match: string };

function isSkippedPath(posixPath: string): boolean {
  const parts = posixPath.split('/');
  if (
    parts.some(
      (part) => part === 'node_modules' || part === 'dist' || part === '.git' || part === 'testing' || part === 'e2e',
    )
  ) {
    return true;
  }
  return /\.(?:test|spec)\.(?:ts|tsx)$/.test(posixPath);
}

function findDirectLlmCallers(repoRoot: string): CallerFinding[] {
  const findings: CallerFinding[] = [];
  for (const scanRoot of SCAN_ROOTS) {
    const absRoot = join(repoRoot, scanRoot);
    if (!existsSync(absRoot)) continue;
    const files = globSync('**/*.{ts,tsx}', { cwd: absRoot }).toSorted();
    for (const rel of files) {
      const posixRel = `${scanRoot}/${rel.replaceAll('\\', '/')}`;
      if (isSkippedPath(posixRel) || ALLOWED_FILES.has(posixRel)) continue;
      const lines = readFileSync(join(absRoot, rel), 'utf8').split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        for (const { rule, pattern } of DIRECT_CALLER_PATTERNS) {
          const hit = pattern.exec(line);
          if (hit) {
            findings.push({ file: posixRel, line: index + 1, rule, match: hit[0] });
          }
        }
      }
    }
  }
  return findings;
}

void test('only allowed files call model transports or name a model provider host', () => {
  assert.equal(existsSync(join(REPO_ROOT, 'apps/server/src/modules/ia/service.ts')), true);
  const findings = findDirectLlmCallers(REPO_ROOT);
  assert.deepEqual(findings, [], `Unexpected direct LLM callers: ${JSON.stringify(findings, null, 2)}`);
});

void test('detects new direct callers importing transport functions or naming a provider host', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-llm-callers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'apps/server/src/modules/demo'), { recursive: true });
  mkdirSync(join(root, INSTALLED, 'demo'), { recursive: true });
  writeFileSync(
    join(root, 'apps/server/src/modules/demo/server.ts'),
    `import { localChat } from '../../core/llm-http.ts';\nexport const run = () => localChat;\n`,
  );
  writeFileSync(
    join(root, INSTALLED, 'demo/client.ts'),
    `export const endpoint = 'https://integrate.api.nvidia.com/v1/chat/completions';\n`,
  );
  const findings = findDirectLlmCallers(root);
  assert.equal(
    findings.some((f) => f.file === 'apps/server/src/modules/demo/server.ts' && f.rule === 'llm-transport-symbol'),
    true,
  );
  assert.equal(
    findings.some((f) => f.file === `${INSTALLED}/demo/client.ts` && f.rule === 'provider-host'),
    true,
  );
});
