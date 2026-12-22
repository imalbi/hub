import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findMissingTools, hasToolInPath } from './module-tools.ts';
import { toolNameSchema } from './tool-name.ts';

void test('toolNameSchema accepts plain program names and rejects paths, spaces and shell chars', () => {
  for (const valid of ['pdftotext', 'pw-dump', 'wpctl', 'python3.12', 'g++', 'node_bin']) {
    assert.equal(toolNameSchema.safeParse(valid).success, true, valid);
  }
  for (const invalid of [
    '',
    ' ',
    '/usr/bin/pdftotext',
    './pdftotext',
    'a/b',
    'a\\b',
    'pdf totext',
    'pdftotext;id',
    'pdftotext|cat',
    '$(whoami)',
    '`id`',
    'a&b',
    'a>b',
    '-flag',
    '../bin',
    '.hidden',
    'a'.repeat(65),
  ]) {
    assert.equal(toolNameSchema.safeParse(invalid).success, false, invalid);
  }
});

void test('hasToolInPath checks executable regular files in absolute PATH entries without running them', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-tools-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  const otherDir = join(dir, 'other');
  await mkdir(binDir);
  await mkdir(otherDir);

  const okFile = join(binDir, 'demo-ok');
  // Would fail or create a file if ever executed.
  await writeFile(okFile, `#!/bin/sh\ntouch ${JSON.stringify(join(dir, 'executed'))}\nexit 1\n`);
  await chmod(okFile, 0o755);

  const noExecFile = join(binDir, 'demo-noexec');
  await writeFile(noExecFile, '#!/bin/sh\n');
  await chmod(noExecFile, 0o644);

  const subDir = join(binDir, 'demo-dir');
  await mkdir(subDir);
  await chmod(subDir, 0o755);

  const targetFile = join(otherDir, 'real-tool');
  await writeFile(targetFile, '#!/bin/sh\n');
  await chmod(targetFile, 0o755);
  await symlink(targetFile, join(binDir, 'demo-link'));

  const pathEnv = `relative/dir::${binDir}`;
  assert.equal(hasToolInPath('demo-ok', pathEnv), true);
  assert.equal(hasToolInPath('demo-link', pathEnv), true);
  assert.equal(hasToolInPath('demo-noexec', pathEnv), false);
  assert.equal(hasToolInPath('demo-dir', pathEnv), false);
  assert.equal(hasToolInPath('demo-absent', pathEnv), false);
  assert.equal(hasToolInPath('bad/name', pathEnv), false);
  assert.equal(hasToolInPath('demo-ok', ''), false);
  assert.equal(
    findMissingTools(['demo-ok', 'demo-absent', 'demo-absent'], (name) => hasToolInPath(name, pathEnv)).join(','),
    'demo-absent',
  );
});
