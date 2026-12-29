import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { scanCommitMessage, scanCommitRange } from './guard-commits.ts';

function isolatedEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
}

const repoScriptsDir = fileURLToPath(new URL('.', import.meta.url));
const repoHooksDir = fileURLToPath(new URL('../.githooks', import.meta.url));

function setupHookRepo(t: { after: (fn: () => void) => void }, withRemote = false) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-hooks-test-'));
  const remoteDir = withRemote ? mkdtempSync(join(tmpdir(), 'hub-hooks-remote-')) : '';
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (remoteDir) rmSync(remoteDir, { recursive: true, force: true });
  });

  const env = isolatedEnv();
  const git = (args: string[], options: { input?: string; allowFail?: boolean } = {}) => {
    const res = spawnSync('git', args, {
      cwd: dir,
      env,
      encoding: 'utf8',
      input: options.input,
    });
    if (!options.allowFail && res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stdout}${res.stderr}`);
    }
    return res;
  };

  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.org']);

  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  for (const file of [
    'private-scanner.ts',
    'guard-private.ts',
    'guard-modules.ts',
    'guard-commits.ts',
    'module-imports.ts',
    'verify-stamp.ts',
  ]) {
    copyFileSync(join(repoScriptsDir, file), join(dir, 'scripts', file));
  }
  for (const hook of ['commit-msg', 'pre-commit', 'pre-push']) {
    const dest = join(dir, '.githooks', hook);
    copyFileSync(join(repoHooksDir, hook), dest);
    chmodSync(dest, 0o755);
  }
  writeFileSync(
    join(dir, '.gitignore'),
    'node_modules/\npnpm-lock.yaml\nmodules[.]local/\nmodules[.]installed\nmodules[.]repos\n.private-words\n',
  );
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'hook-fixture',
      private: true,
      type: 'module',
      scripts: {
        guard: 'node scripts/guard-private.ts && node scripts/guard-modules.ts',
        verify: 'node scripts/verify-stamp.ts write',
      },
    }),
  );
  git(['config', 'core.hooksPath', '.githooks']);
  git(['add', '-A']);
  git(['commit', '--no-verify', '-m', 'chore: initial fixture']);

  if (remoteDir) {
    execFileSync('git', ['init', '--bare', '--quiet', remoteDir], { env });
    git(['remote', 'add', 'origin', remoteDir]);
    git(['push', '--no-verify', '-u', 'origin', 'main']);
  }

  return { dir, git, env };
}

void test('G2: commit-msg rejects private words and private emails while passing clean messages', (t) => {
  const secretEmail = ['user', 'corp.invalid'].join('@');
  const leakEmail = ['person', 'mail.invalid'].join('@');
  assert.deepEqual(scanCommitMessage(`feat: clean message\n# comment SecretName ${secretEmail}\n`, ['SecretName']), []);

  const repo = setupHookRepo(t);
  writeFileSync(join(repo.dir, '.private-words'), 'SecretProjectToken\n');
  writeFileSync(join(repo.dir, 'notes.txt'), 'clean notes\n');
  repo.git(['add', 'notes.txt']);
  execFileSync(process.execPath, [join(repo.dir, 'scripts/verify-stamp.ts'), 'write'], {
    cwd: repo.dir,
    env: repo.env,
  });

  const badEmail = repo.git(['commit', '-m', `fix: contact ${leakEmail}`], { allowFail: true });
  assert.notEqual(badEmail.status, 0);

  const badWord = repo.git(['commit', '-m', 'fix: mention SecretProjectToken'], { allowFail: true });
  assert.notEqual(badWord.status, 0);

  const clean = repo.git(['commit', '-m', 'docs: add clean notes'], { allowFail: true });
  assert.equal(clean.status, 0, `${clean.stdout}${clean.stderr}`);
});

void test('G2: pre-push scans unpushed commits for private words and emails', (t) => {
  const repo = setupHookRepo(t, true);
  writeFileSync(join(repo.dir, '.private-words'), 'HiddenVendor\n');
  writeFileSync(join(repo.dir, 'clean.txt'), 'ok\n');
  repo.git(['add', 'clean.txt']);
  repo.git(['commit', '--no-verify', '-m', 'feat: integrate HiddenVendor']);

  const findings = scanCommitRange(repo.dir, ['origin/main..HEAD'], ['HiddenVendor']);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.rule, 'private-word');

  const blockedPush = repo.git(['push', 'origin', 'main'], { allowFail: true });
  assert.notEqual(blockedPush.status, 0);

  repo.git(['commit', '--amend', '--no-verify', '-m', 'feat: clean vendor adapter']);
  const cleanPush = repo.git(['push', 'origin', 'main'], { allowFail: true });
  assert.equal(cleanPush.status, 0, `${cleanPush.stdout}${cleanPush.stderr}`);
});

void test('G5: pre-commit rejects unstaged tracked edits or untracked files and allows a clean tree', (t) => {
  const repo = setupHookRepo(t);
  writeFileSync(join(repo.dir, 'code.ts'), 'export const a = 1;\n');
  repo.git(['add', 'code.ts']);
  repo.git(['commit', '--no-verify', '-m', 'add code']);

  // Stage an edit, then introduce an unstaged modification to tracked file.
  writeFileSync(join(repo.dir, 'code.ts'), 'export const a = 2;\n');
  repo.git(['add', 'code.ts']);
  writeFileSync(join(repo.dir, 'code.ts'), 'export const a = 3;\n');
  const dirtyTracked = repo.git(['commit', '-m', 'should fail with unstaged change'], { allowFail: true });
  assert.notEqual(dirtyTracked.status, 0);
  assert.match(dirtyTracked.stderr, /stage or stash unstaged\/untracked files/);

  // Re-stage so tracked matches, then add an untracked file.
  repo.git(['add', 'code.ts']);
  writeFileSync(join(repo.dir, 'scratch.tmp'), 'untracked\n');
  const dirtyUntracked = repo.git(['commit', '-m', 'should fail with untracked file'], { allowFail: true });
  assert.notEqual(dirtyUntracked.status, 0);
  assert.match(dirtyUntracked.stderr, /stage or stash unstaged\/untracked files/);

  // Remove untracked file and verify commit succeeds cleanly.
  rmSync(join(repo.dir, 'scratch.tmp'));
  const clean = repo.git(['commit', '-m', 'clean code change'], { allowFail: true });
  assert.equal(clean.status, 0, `${clean.stdout}${clean.stderr}`);
});

void test('A1: private word added in a middle commit and removed later stops push in both range forms', (t) => {
  const repo = setupHookRepo(t, true);
  const word = 'CobaltHarbor';
  writeFileSync(join(repo.dir, '.private-words'), `${word}\n`);

  writeFileSync(join(repo.dir, 'notes.txt'), `meeting with ${word}\n`);
  repo.git(['add', 'notes.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: add draft notes']);

  writeFileSync(join(repo.dir, 'notes.txt'), 'clean draft notes\n');
  repo.git(['add', 'notes.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: scrub draft notes']);

  writeFileSync(join(repo.dir, 'extra.txt'), 'clean extra\n');
  repo.git(['add', 'extra.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: add extra note']);

  for (const revArgs of [['origin/main..HEAD'], ['HEAD', '--not', '--remotes']]) {
    const findings = scanCommitRange(repo.dir, revArgs, [word]);
    assert.equal(findings.length, 1, revArgs.join(' '));
    assert.equal(findings[0]?.rule, 'private-word');
    assert.match(findings[0]?.file ?? '', /^commit:[0-9a-f]{7}:notes\.txt$/);
    assert.equal(findings[0]?.masked, 'co***');
    assert.equal(JSON.stringify(findings).toLowerCase().includes(word.toLowerCase()), false);
  }

  const push = repo.git(['push', 'origin', 'main'], { allowFail: true });
  assert.notEqual(push.status, 0);
  assert.match(push.stdout, /private-word/);
  assert.equal((push.stdout + push.stderr).toLowerCase().includes(word.toLowerCase()), false);
});

void test('A1: renamed files check forbidden names and private-word filenames even when blob is unchanged', (t) => {
  const repo = setupHookRepo(t, true);
  const word = 'AmberQuarry';

  writeFileSync(join(repo.dir, 'draft.txt'), 'plain clean body\n');
  repo.git(['add', 'draft.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: add draft']);

  repo.git(['mv', 'draft.txt', 'docs-note.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: move draft']);

  mkdirSync(join(repo.dir, 'docs'), { recursive: true });
  repo.git(['mv', 'docs-note.txt', `docs/${word}.txt`]);
  repo.git(['commit', '--no-verify', '-m', 'docs: categorize note']);

  repo.git(['mv', `docs/${word}.txt`, '.env.local']);
  repo.git(['commit', '--no-verify', '-m', 'chore: accidental env name']);

  repo.git(['rm', '.env.local']);
  repo.git(['commit', '--no-verify', '-m', 'chore: remove env file']);

  const findings = scanCommitRange(repo.dir, ['origin/main..HEAD'], [word]);
  assert.ok(findings.some((f) => f.rule === 'private-word' && f.file.endsWith(`:docs/${word}.txt`)));
  assert.ok(findings.some((f) => f.rule === 'forbidden-file' && f.file.endsWith(':.env.local') && f.masked === '**'));
});

void test('A1: merge commit introducing a leak in conflict resolution is caught; clean merge passes', (t) => {
  const repo = setupHookRepo(t, true);
  const word = 'SilverPine';

  writeFileSync(join(repo.dir, 'shared.txt'), 'base\n');
  repo.git(['add', 'shared.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: base shared']);
  repo.git(['push', '--no-verify', 'origin', 'main']);

  repo.git(['checkout', '--quiet', '-b', 'side']);
  writeFileSync(join(repo.dir, 'side.txt'), 'clean side\n');
  writeFileSync(join(repo.dir, 'shared.txt'), 'side\n');
  repo.git(['add', '-A']);
  repo.git(['commit', '--no-verify', '-m', 'docs: side edit']);

  repo.git(['checkout', '--quiet', 'main']);
  writeFileSync(join(repo.dir, 'main.txt'), 'clean main\n');
  repo.git(['add', 'main.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: main edit']);

  repo.git(['merge', '--no-edit', 'side']);
  assert.deepEqual(scanCommitRange(repo.dir, ['origin/main..HEAD'], [word]), []);

  repo.git(['reset', '--hard', 'HEAD~1']);
  writeFileSync(join(repo.dir, 'shared.txt'), 'main conflict\n');
  repo.git(['add', 'shared.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: conflicting main edit']);

  repo.git(['merge', '--no-commit', 'side'], { allowFail: true });
  writeFileSync(join(repo.dir, 'shared.txt'), `resolved with ${word}\n`);
  repo.git(['add', 'shared.txt']);
  repo.git(['commit', '--no-verify', '-m', 'merge: resolve conflict']);

  const findings = scanCommitRange(repo.dir, ['origin/main..HEAD'], [word]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.rule, 'private-word');
  assert.match(findings[0]?.file ?? '', /^commit:[0-9a-f]{7}:shared\.txt$/);
  assert.equal(JSON.stringify(findings).toLowerCase().includes(word.toLowerCase()), false);
});

void test('A1: deleted files, binaries, allow comments and clean ranges behave like guard-private', (t) => {
  const repo = setupHookRepo(t, true);
  const word = 'VelvetBridge';
  const privatePath = ['', 'home', 'exampleuser', 'secret'].join('/');

  writeFileSync(join(repo.dir, 'remove-me.txt'), 'old clean text\n');
  repo.git(['add', 'remove-me.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: add removable file']);
  repo.git(['push', '--no-verify', 'origin', 'main']);

  repo.git(['rm', 'remove-me.txt']);
  writeFileSync(join(repo.dir, 'blob.bin'), Buffer.concat([Buffer.from(word), Buffer.from([0, 1, 2])]));
  writeFileSync(join(repo.dir, 'allowed.ts'), `const p = '${privatePath}'; // guard-private: allow Test fixture\n`);
  repo.git(['add', '-A']);
  repo.git(['commit', '--no-verify', '-m', 'chore: delete, add binary and allowed fixture']);
  assert.deepEqual(scanCommitRange(repo.dir, ['origin/main..HEAD'], [word]), []);

  writeFileSync(join(repo.dir, 'leak.txt'), `${privatePath}\n`);
  repo.git(['add', 'leak.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: add temp path']);
  repo.git(['rm', 'leak.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: remove temp path']);

  const findings = scanCommitRange(repo.dir, ['origin/main..HEAD'], [word]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.rule, 'home-path');
  assert.equal(findings[0]?.masked, '/h***');
  assert.equal(JSON.stringify(findings).includes(privatePath), false);

  symlinkSync(word, join(repo.dir, 'bad-link'));
  repo.git(['add', 'bad-link']);
  repo.git(['commit', '--no-verify', '-m', 'chore: add link']);
  const withLink = scanCommitRange(repo.dir, ['origin/main..HEAD'], [word]);
  assert.ok(withLink.some((f) => f.rule === 'private-word' && f.file.endsWith(':bad-link')));
});

void test('A1: SHA --not --remotes scans the root commit on first push and git errors fail closed', (t) => {
  const repo = setupHookRepo(t);
  const word = 'CedarLantern';
  const remoteDir = mkdtempSync(join(tmpdir(), 'hub-hooks-empty-remote-'));
  t.after(() => rmSync(remoteDir, { recursive: true, force: true }));
  execFileSync('git', ['init', '--bare', '--quiet', remoteDir], { env: repo.env });
  repo.git(['remote', 'add', 'origin', remoteDir]);

  writeFileSync(join(repo.dir, '.private-words'), `${word}\n`);
  writeFileSync(join(repo.dir, 'mid.txt'), `${word}\n`);
  repo.git(['add', 'mid.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: add word']);

  writeFileSync(join(repo.dir, 'mid.txt'), 'clean\n');
  repo.git(['add', 'mid.txt']);
  repo.git(['commit', '--no-verify', '-m', 'docs: remove word']);

  const push = repo.git(['push', 'origin', 'main'], { allowFail: true });
  assert.notEqual(push.status, 0);
  assert.match(push.stdout, /private-word/);

  const badRef = spawnSync(
    process.execPath,
    [join(repo.dir, 'scripts/guard-commits.ts'), '--range', 'missing-ref..HEAD'],
    {
      cwd: repo.dir,
      env: repo.env,
      encoding: 'utf8',
    },
  );
  assert.notEqual(badRef.status, 0);
  assert.match(badRef.stderr, /guard-commits:/);
});
