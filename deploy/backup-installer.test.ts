import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import {
  renderBackupUnits,
  runBackupInstaller,
  validateResticEnv,
  type BackupFs,
  type BackupTemplates,
} from './backup-installer.ts';
import { collectBackupTargets, runResticBackup, type BackupTargetFs } from './restic-backup.ts';

type FakeEntry = {
  kind: 'file' | 'symlink';
  content: string;
  mode: number;
};

function createFakeFs(initial: Record<string, string | FakeEntry> = {}): {
  fs: BackupFs;
  files: Map<string, FakeEntry>;
} {
  const files = new Map<string, FakeEntry>();
  for (const [path, entry] of Object.entries(initial)) {
    files.set(path, typeof entry === 'string' ? { kind: 'file', content: entry, mode: 0o600 } : { ...entry });
  }
  const enoent = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });

  const fs: BackupFs = {
    lstatSync(path) {
      const entry = files.get(path);
      if (!entry) throw enoent(path);
      return {
        isFile: () => entry.kind === 'file',
        isDirectory: () => false,
        mode: entry.mode,
      };
    },
    readFileSync(path) {
      const entry = files.get(path);
      if (!entry) throw enoent(path);
      return entry.content;
    },
    writeFileSync(path, data, options) {
      if (options?.flag === 'wx' && files.has(path)) {
        throw Object.assign(new Error(`EEXIST: ${path}`), { code: 'EEXIST' });
      }
      files.set(path, { kind: 'file', content: data, mode: options?.mode ?? 0o600 });
    },
    mkdirSync() {
      return undefined;
    },
    renameSync(oldPath, newPath) {
      const entry = files.get(oldPath);
      if (!entry) throw enoent(oldPath);
      files.set(newPath, entry);
      files.delete(oldPath);
    },
    rmSync(path) {
      files.delete(path);
    },
    unlinkSync(path) {
      if (!files.has(path)) throw enoent(path);
      files.delete(path);
    },
    copyFileSync(src, dest) {
      const entry = files.get(src);
      if (!entry) throw enoent(src);
      files.set(dest, { ...entry });
    },
  };
  return { fs, files };
}

const realTemplates: BackupTemplates = {
  service: readFileSync(new URL('./hub-backup.service', import.meta.url), 'utf8'),
  timer: readFileSync(new URL('./hub-backup.timer', import.meta.url), 'utf8'),
};

const validEnvText = [
  'RESTIC_REPOSITORY=s3:https://acct123.r2.cloudflarestorage.com/hub-backups/hub',
  'RESTIC_PASSWORD_FILE=/etc/hub/restic-pass',
  'AWS_ACCESS_KEY_ID=test-access-key',
  'AWS_SECRET_ACCESS_KEY=test-secret-key',
].join('\n');

const baseOpts = {
  repo: '/opt/hub',
  node: '/opt/node/bin/node',
  configDir: '/tmp/fake-config',
  stateDir: '/tmp/fake-state/hub',
  envFile: '/tmp/fake-config/hub/restic.env',
  backupDir: '/tmp/fake-state/hub/backups',
  templates: realTemplates,
};

void test('env example ships placeholders only and no real secrets', () => {
  const example = readFileSync(new URL('./hub-backup.env.example', import.meta.url), 'utf8');
  const { fs } = createFakeFs({ '/tmp/env.example': example });
  const result = validateResticEnv('/tmp/env.example', fs);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reasons.length, 4);
  }
});

void test('renderBackupUnits renders valid service and timer with escaped paths', () => {
  const rendered = renderBackupUnits({
    repo: '/opt/hub %repo',
    node: '/opt/node/bin/node',
    envFile: '/tmp/cfg/restic.env',
    backupDir: '/tmp/state/backups',
    templates: realTemplates,
  });
  assert.match(rendered.service, /Type=oneshot/);
  assert.match(rendered.service, /EnvironmentFile=\/tmp\/cfg\/restic\.env/);
  assert.match(
    rendered.service,
    /ExecStart=:"\/opt\/node\/bin\/node" "\/opt\/hub %%repo\/deploy\/restic-backup\.ts" "--backup-dir" "\/tmp\/state\/backups"/,
  );
  assert.match(rendered.timer, /Persistent=true/);
  assert.match(rendered.timer, /RandomizedDelaySec=/);
  assert.match(rendered.timer, /WantedBy=timers\.target/);
});

void test('dry-run writes nothing and executes no systemctl commands even when env is missing', () => {
  const { fs, files } = createFakeFs();
  const commands: string[][] = [];
  const output = runBackupInstaller({
    ...baseOpts,
    apply: false,
    uninstall: false,
    fs,
    exec: (binary, args) => commands.push([binary, ...args]),
  });
  assert.match(output, /Dry run: no files or services changed/);
  assert.match(output, /Env check: REFUSED \(Missing env file/);
  assert.equal(files.size, 0);
  assert.equal(commands.length, 0);
});

void test('apply refuses when env file is missing, symlinked, incomplete, relative password path, or has placeholders', () => {
  const badCases: { label: string; entry?: FakeEntry; pattern: RegExp }[] = [
    { label: 'missing', pattern: /Missing env file/ },
    { label: 'symlink', entry: { kind: 'symlink', content: validEnvText, mode: 0o777 }, pattern: /symlink/ },
    {
      label: 'missing keys',
      entry: { kind: 'file', content: 'RESTIC_REPOSITORY=s3:https://r2.test/bucket\n', mode: 0o600 },
      pattern: /Missing RESTIC_PASSWORD_FILE/,
    },
    {
      label: 'placeholder',
      entry: {
        kind: 'file',
        content: validEnvText.replace('test-secret-key', '<r2-secret-access-key>'),
        mode: 0o600,
      },
      pattern: /AWS_SECRET_ACCESS_KEY still contains a placeholder/,
    },
    {
      label: 'relative password file',
      entry: {
        kind: 'file',
        content: validEnvText.replace('/etc/hub/restic-pass', 'relative-pass'),
        mode: 0o600,
      },
      pattern: /RESTIC_PASSWORD_FILE must be an absolute path/,
    },
  ];

  for (const item of badCases) {
    const initial: Record<string, FakeEntry> = item.entry ? { [baseOpts.envFile]: item.entry } : {};
    const { fs, files } = createFakeFs(initial);
    const commands: string[][] = [];
    assert.throws(
      () =>
        runBackupInstaller({
          ...baseOpts,
          apply: true,
          uninstall: false,
          fs,
          exec: (binary, args) => commands.push([binary, ...args]),
        }),
      item.pattern,
      item.label,
    );
    assert.equal(commands.length, 0, `${item.label}: should not call systemctl`);
    assert.equal(files.has('/tmp/fake-config/systemd/user/hub-backup.service'), false, item.label);
    assert.equal(files.has('/tmp/fake-config/systemd/user/hub-backup.timer'), false, item.label);
  }
});

void test('apply writes units + manifest and enables timer when env file is valid, and uninstall removes them cleanly', () => {
  const { fs, files } = createFakeFs({ [baseOpts.envFile]: validEnvText });
  const commands: string[][] = [];

  const installOut = runBackupInstaller({
    ...baseOpts,
    apply: true,
    uninstall: false,
    fs,
    exec: (binary, args) => commands.push([binary, ...args]),
  });
  assert.match(installOut, /Env check: ok/);
  assert.equal(files.has('/tmp/fake-config/systemd/user/hub-backup.service'), true);
  assert.equal(files.has('/tmp/fake-config/systemd/user/hub-backup.timer'), true);
  assert.equal(files.has('/tmp/fake-state/hub/backup-install.json'), true);
  assert.deepEqual(commands, [
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'enable', '--now', 'hub-backup.timer'],
  ]);

  // Remove the env file to verify uninstall still succeeds without it.
  files.delete(baseOpts.envFile);
  commands.length = 0;

  runBackupInstaller({
    ...baseOpts,
    apply: true,
    uninstall: true,
    fs,
    exec: (binary, args) => commands.push([binary, ...args]),
  });
  assert.equal(files.has('/tmp/fake-config/systemd/user/hub-backup.service'), false);
  assert.equal(files.has('/tmp/fake-config/systemd/user/hub-backup.timer'), false);
  assert.equal(files.has('/tmp/fake-state/hub/backup-install.json'), false);
  assert.deepEqual(commands, [
    ['systemctl', '--user', 'disable', '--now', 'hub-backup.timer'],
    ['systemctl', '--user', 'daemon-reload'],
  ]);
});

void test('installer refuses unowned existing unit and modified owned unit', () => {
  const { fs } = createFakeFs({
    [baseOpts.envFile]: validEnvText,
    '/tmp/fake-config/systemd/user/hub-backup.timer': '[Timer]\nOnCalendar=daily\n',
  });
  assert.throws(
    () =>
      runBackupInstaller({
        ...baseOpts,
        apply: false,
        uninstall: false,
        fs,
      }),
    /not owned by this installer/,
  );

  const owned = createFakeFs({ [baseOpts.envFile]: validEnvText });
  runBackupInstaller({ ...baseOpts, apply: true, uninstall: false, fs: owned.fs, exec: () => {} });
  owned.files.set('/tmp/fake-config/systemd/user/hub-backup.service', {
    kind: 'file',
    content: '[Service]\nExecStart=/bin/true\n',
    mode: 0o600,
  });
  assert.throws(
    () => runBackupInstaller({ ...baseOpts, apply: true, uninstall: false, fs: owned.fs, exec: () => {} }),
    /changed; refusing/,
  );
});

void test('runResticBackup collects dated folders and replicas/primary, invokes restic with expected args, and refuses placeholders', () => {
  const dirTree = new Map<string, { isDirectory: boolean; isSymbolicLink: boolean; children: string[] }>([
    [
      '/backups',
      {
        isDirectory: true,
        isSymbolicLink: false,
        children: ['2026-12-07', '2026-12-08', 'notes.tmp', '2026-12-08.partial', 'replicas'],
      },
    ],
    ['/backups/2026-12-07', { isDirectory: true, isSymbolicLink: false, children: [] }],
    ['/backups/2026-12-08', { isDirectory: true, isSymbolicLink: false, children: [] }],
    ['/backups/notes.tmp', { isDirectory: true, isSymbolicLink: false, children: [] }],
    ['/backups/2026-12-08.partial', { isDirectory: true, isSymbolicLink: false, children: [] }],
    ['/backups/replicas', { isDirectory: true, isSymbolicLink: false, children: ['primary'] }],
    ['/backups/replicas/primary', { isDirectory: true, isSymbolicLink: false, children: [] }],
  ]);
  const targetFs: BackupTargetFs = {
    lstatSync(path) {
      const node = dirTree.get(path);
      if (!node) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      return { isDirectory: () => node.isDirectory, isSymbolicLink: () => node.isSymbolicLink };
    },
    readdirSync(path) {
      const node = dirTree.get(path);
      if (!node) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      return node.children.map((name) => {
        const child = dirTree.get(`${dirname(path + '/x')}/${name}`);
        return {
          name,
          isDirectory: () => child?.isDirectory ?? false,
          isSymbolicLink: () => child?.isSymbolicLink ?? false,
        };
      });
    },
  };

  assert.deepEqual(collectBackupTargets('/backups', targetFs), [
    '/backups/2026-12-07',
    '/backups/2026-12-08',
    '/backups/replicas/primary',
  ]);

  const calls: { binary: string; args: string[] }[] = [];
  runResticBackup({
    backupDir: '/backups',
    env: {
      RESTIC_REPOSITORY: 's3:https://acct123.r2.cloudflarestorage.com/hub-backups/hub',
      RESTIC_PASSWORD_FILE: '/etc/hub/restic-pass',
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'test-secret-key',
    },
    fs: targetFs,
    exec: (binary, args) => calls.push({ binary, args }),
  });

  assert.deepEqual(calls, [
    {
      binary: 'restic',
      args: ['backup', '/backups/2026-12-07', '/backups/2026-12-08', '/backups/replicas/primary'],
    },
    {
      binary: 'restic',
      args: ['forget', '--keep-daily', '7', '--keep-weekly', '4', '--keep-monthly', '6', '--prune'],
    },
    {
      binary: 'restic',
      args: ['check', '--read-data-subset=5%'],
    },
  ]);

  assert.throws(
    () =>
      runResticBackup({
        backupDir: '/backups',
        env: {
          RESTIC_REPOSITORY: 's3:https://<account-id>.r2.cloudflarestorage.com/<bucket>/hub',
          RESTIC_PASSWORD_FILE: '/etc/hub/restic-pass',
          AWS_ACCESS_KEY_ID: 'test-access-key',
          AWS_SECRET_ACCESS_KEY: 'test-secret-key',
        },
        fs: targetFs,
        exec: () => {},
      }),
    /placeholder/,
  );
});
