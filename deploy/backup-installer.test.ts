import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { renderBackupUnits, runBackupInstaller, type BackupFs, type BackupTemplates } from './backup-installer.ts';
import {
  collectBackupTargets,
  resticEnvFromKeyring,
  resticProcessEnv,
  runResticBackup,
  type BackupTargetFs,
  type SecretToolExec,
} from './restic-backup.ts';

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

const invented: Record<string, string> = {
  'access-key-id': 'test-access-key',
  'secret-access-key': 'test-secret-key',
  endpoint: 'https://acct123.r2.test/',
  'restic-password': 'test-passphrase',
};

function fakeSecretTool(entries: Record<string, string> = invented): SecretToolExec {
  return (_binary, args) => {
    const value = entries[args.at(-1) ?? ''];
    if (value === undefined) throw Object.assign(new Error('Command failed'), { status: 1, stdout: '' });
    return `${value}\n`;
  };
}

const baseOpts = {
  repo: '/opt/hub',
  node: '/opt/node/bin/node',
  configDir: '/tmp/fake-config',
  stateDir: '/tmp/fake-state/hub',
  backupDir: '/tmp/fake-state/hub/backups',
  templates: realTemplates,
  secretTool: fakeSecretTool(),
};

void test('resticEnvFromKeyring builds the restic env from the four entries, without the password', () => {
  const calls: string[][] = [];
  const lookup = fakeSecretTool({ ...invented, 'access-key-id': '  test-access-key  ' });
  const env = resticEnvFromKeyring((binary, args) => {
    calls.push([binary, ...args]);
    return lookup(binary, args);
  });
  assert.deepEqual(env, {
    AWS_ACCESS_KEY_ID: 'test-access-key',
    AWS_SECRET_ACCESS_KEY: 'test-secret-key',
    RESTIC_REPOSITORY: 's3:https://acct123.r2.test/hub-backup/hub',
    RESTIC_PASSWORD_COMMAND: 'secret-tool lookup service hub-backup key restic-password',
  });
  assert.deepEqual(
    calls,
    ['access-key-id', 'secret-access-key', 'endpoint', 'restic-password'].map((name) => [
      'secret-tool',
      'lookup',
      'service',
      'hub-backup',
      'key',
      name,
    ]),
  );
});

void test('resticEnvFromKeyring names missing or empty entries and never leaks a value', () => {
  const failing: SecretToolExec = (binary, args) => {
    if (args.at(-1) === 'secret-access-key') {
      throw Object.assign(new Error('Command failed: test-leak'), { stdout: 'test-leak', stderr: 'test-leak' });
    }
    return args.at(-1) === 'endpoint' ? ' \n' : fakeSecretTool()(binary, args);
  };
  assert.throws(
    () => resticEnvFromKeyring(failing),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /: secret-access-key, endpoint\./);
      assert.doesNotMatch(inspect(error), /test-leak|test-access-key|test-passphrase/);
      return true;
    },
  );
  assert.throws(
    () =>
      resticEnvFromKeyring(() => {
        throw Object.assign(new Error('spawnSync secret-tool ENOENT'), { code: 'ENOENT' });
      }),
    /access-key-id, secret-access-key, endpoint, restic-password/,
  );
});

void test('resticProcessEnv drops inherited restic password and repository file variables', () => {
  const env = resticProcessEnv(resticEnvFromKeyring(fakeSecretTool()), {
    PATH: '/usr/bin',
    RESTIC_PASSWORD: 'old',
    RESTIC_PASSWORD_FILE: '/old',
    RESTIC_REPOSITORY_FILE: '/old',
    RESTIC_REPOSITORY: 'old',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.RESTIC_REPOSITORY, 's3:https://acct123.r2.test/hub-backup/hub');
  assert.equal('RESTIC_PASSWORD' in env, false);
  assert.equal('RESTIC_PASSWORD_FILE' in env, false);
  assert.equal('RESTIC_REPOSITORY_FILE' in env, false);
});

void test('renderBackupUnits renders valid service and timer with escaped paths', () => {
  const rendered = renderBackupUnits({
    repo: '/opt/hub %repo',
    node: '/opt/node/bin/node',
    backupDir: '/tmp/state/backups',
    templates: realTemplates,
  });
  assert.match(rendered.service, /Type=oneshot/);
  assert.doesNotMatch(rendered.service, /EnvironmentFile/);
  assert.match(
    rendered.service,
    /ExecStart=:"\/opt\/node\/bin\/node" "\/opt\/hub %%repo\/deploy\/restic-backup\.ts" "--backup-dir" "\/tmp\/state\/backups"/,
  );
  assert.match(rendered.timer, /Persistent=true/);
  assert.match(rendered.timer, /RandomizedDelaySec=/);
  assert.match(rendered.timer, /WantedBy=timers\.target/);
});

void test('dry-run writes nothing and executes no systemctl commands even when keyring entries are missing', () => {
  const { fs, files } = createFakeFs();
  const commands: string[][] = [];
  const output = runBackupInstaller({
    ...baseOpts,
    apply: false,
    uninstall: false,
    fs,
    secretTool: fakeSecretTool({}),
    exec: (binary, args) => commands.push([binary, ...args]),
  });
  assert.match(output, /Dry run: no files or services changed/);
  assert.match(output, /Keyring check: REFUSED \(.*access-key-id, secret-access-key, endpoint, restic-password/);
  assert.equal(files.size, 0);
  assert.equal(commands.length, 0);
});

void test('apply refuses when a keyring entry is missing', () => {
  const { 'restic-password': _omitted, ...incomplete } = invented;
  const { fs, files } = createFakeFs();
  const commands: string[][] = [];
  assert.throws(
    () =>
      runBackupInstaller({
        ...baseOpts,
        apply: true,
        uninstall: false,
        fs,
        secretTool: fakeSecretTool(incomplete),
        exec: (binary, args) => commands.push([binary, ...args]),
      }),
    /Refusing to enable hub-backup\.timer: .*: restic-password\./,
  );
  assert.equal(commands.length, 0);
  assert.equal(files.size, 0);
});

void test('apply writes units + manifest and enables timer when the keyring is complete, and uninstall removes them cleanly', () => {
  const { fs, files } = createFakeFs();
  const commands: string[][] = [];

  const installOut = runBackupInstaller({
    ...baseOpts,
    apply: true,
    uninstall: false,
    fs,
    exec: (binary, args) => commands.push([binary, ...args]),
  });
  assert.match(installOut, /Keyring check: ok/);
  assert.equal(files.has('/tmp/fake-config/systemd/user/hub-backup.service'), true);
  assert.equal(files.has('/tmp/fake-config/systemd/user/hub-backup.timer'), true);
  assert.equal(files.has('/tmp/fake-state/hub/backup-install.json'), true);
  assert.deepEqual(commands, [
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'enable', '--now', 'hub-backup.timer'],
  ]);

  // Uninstall must succeed without the keyring entries.
  commands.length = 0;

  runBackupInstaller({
    ...baseOpts,
    apply: true,
    uninstall: true,
    fs,
    secretTool: fakeSecretTool({}),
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

  const owned = createFakeFs();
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

void test('runResticBackup collects dated folders and replicas/primary, invokes restic with expected args', () => {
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

  const env = { RESTIC_REPOSITORY: 's3:https://acct123.r2.test/hub-backup/hub' };
  const calls: { binary: string; args: string[] }[] = [];
  runResticBackup({
    backupDir: '/backups',
    env,
    fs: targetFs,
    exec: (binary, args, childEnv) => {
      assert.equal(childEnv, env);
      calls.push({ binary, args });
    },
  });

  assert.deepEqual(calls, [
    {
      binary: 'restic',
      args: ['backup', '/backups/2026-12-07', '/backups/2026-12-08', '/backups/replicas/primary'],
    },
    {
      binary: 'restic',
      args: [
        'forget',
        '--group-by',
        'host',
        '--keep-daily',
        '7',
        '--keep-weekly',
        '4',
        '--keep-monthly',
        '6',
        '--prune',
      ],
    },
    {
      binary: 'restic',
      args: ['check', '--read-data-subset=5%'],
    },
  ]);
});
