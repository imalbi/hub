import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { applyPendingRestore } from '../apps/server/src/core/replica-boot.ts';
import type { DeployRun, DeployRunResult } from './server-deployer.ts';
import {
  discoverLocalDatabases,
  discoverRequiredSecretKeys,
  FAILBACK_STEPS,
  runServerMigrate,
  verifyMigratedState,
} from './server-migrate.ts';

function createSqliteFixture(dbPath: string, table: string, rowValue: string): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE ${table} (id INTEGER PRIMARY KEY, body TEXT NOT NULL);`);
    db.prepare(`INSERT INTO ${table} (body) VALUES (?)`).run(rowValue);
  } finally {
    db.close();
  }
}

function readRowValues(dbPath: string, table: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT body FROM ${table} ORDER BY id`).all();
    return rows.map((row) => String(row.body));
  } finally {
    db.close();
  }
}

function snapshotTreeHashes(rootDir: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(rootDir, full);
        hashes[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  };
  walk(rootDir);
  return hashes;
}

function createFixtureDirs(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hub-server-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const pcStateDir = join(root, 'pc-state');
  const pcDbPath = join(pcStateDir, 'hub.db');
  const serverStateDir = join(root, 'server-state');
  const serverDbPath = join(serverStateDir, 'hub.db');
  const modulesRoot = join(root, 'modules');

  createSqliteFixture(pcDbPath, 'notes', 'pc-note-1');
  createSqliteFixture(join(pcStateDir, 'modules', 'notes.db'), 'module_items', 'pc-item-1');

  createSqliteFixture(serverDbPath, 'notes', 'server-old-note');
  createSqliteFixture(join(serverStateDir, 'modules', 'notes.db'), 'module_items', 'server-old-item');

  mkdirSync(join(modulesRoot, 'alpha'), { recursive: true });
  mkdirSync(join(modulesRoot, 'beta'), { recursive: true });
  mkdirSync(join(modulesRoot, 'mail'), { recursive: true });

  const zodUrl = new URL('../apps/server/node_modules/zod/index.js', import.meta.url).href;
  const moduleUrl = new URL('../apps/server/src/core/module.ts', import.meta.url).href;
  const trpcUrl = new URL('../apps/server/src/core/trpc.ts', import.meta.url).href;

  writeFileSync(
    join(modulesRoot, 'alpha', 'server.ts'),
    [
      `import { z } from ${JSON.stringify(zodUrl)};`,
      `import { defineModule } from ${JSON.stringify(moduleUrl)};`,
      `import { router } from ${JSON.stringify(trpcUrl)};`,
      'export default defineModule({',
      "  name: 'alpha',",
      '  config: z.object({ apiKey: z.string().min(1).meta({ secret: true }) }).optional(),',
      '  create: () => ({ router: router({}) }),',
      '});',
    ].join('\n'),
  );

  writeFileSync(
    join(modulesRoot, 'beta', 'server.ts'),
    [
      `import { z } from ${JSON.stringify(zodUrl)};`,
      `import { defineModule } from ${JSON.stringify(moduleUrl)};`,
      `import { router } from ${JSON.stringify(trpcUrl)};`,
      'export default defineModule({',
      "  name: 'beta',",
      '  config: z.unknown(),',
      '  settingsSchema: z.object({ nested: z.object({ token: z.string().optional().meta({ secret: true }) }) }),',
      '  create: () => ({ router: router({}) }),',
      '});',
    ].join('\n'),
  );

  writeFileSync(
    join(modulesRoot, 'mail', 'server.ts'),
    [
      `import { z } from ${JSON.stringify(zodUrl)};`,
      `import { defineModule } from ${JSON.stringify(moduleUrl)};`,
      `import { router } from ${JSON.stringify(trpcUrl)};`,
      'export default defineModule({',
      "  name: 'mail',",
      "  provides: ['mail'],",
      '  config: z.object({ accounts: z.array(z.object({ label: z.string(), account: z.string() })) }).optional(),',
      '  create: () => ({ router: router({}) }),',
      '});',
    ].join('\n'),
  );

  return {
    root,
    pcStateDir,
    pcDbPath,
    serverStateDir,
    serverDbPath,
    moduleRoots: [modulesRoot] as const,
    deployConfig: {
      kind: 'termux' as const,
      target: 'hub@192.0.2.10:8022',
      remoteDir: 'hub',
      modules: ['alpha', 'beta', 'mail'],
      healthPort: 4180,
    },
  };
}

void test('preview makes no remote calls and lists sources, target paths, commands, and secret key names', async (t) => {
  const { pcDbPath, moduleRoots, deployConfig } = createFixtureDirs(t);
  const calls: Array<{ bin: string; args: string[] }> = [];
  const run: DeployRun = async (bin, args) => {
    calls.push({ bin, args });
    return { stdout: '', stderr: '', code: 0 };
  };

  const output = await runServerMigrate({
    moduleRoots,
    deployConfig,
    localDbPath: pcDbPath,
    apply: false,
    run,
  });

  assert.deepEqual(calls, []);
  assert.match(output, /Preview: no files or processes changed/);
  assert.match(output, /hub\.db/);
  assert.match(output, /modules\/notes\.db/);
  assert.match(output, /restore-pending\.partial\//);
  assert.match(output, /restore-pending\//);
  assert.match(output, /last-migrate-manifest\.json/);
  assert.match(output, /backup\.run/);
  assert.match(output, /systemctl --user stop hub\.service/);
  assert.match(output, /modules\.alpha\.apiKey/);
  assert.match(output, /modules\.beta\.nested\.token/);
  assert.match(output, /modules\.mail\.accounts/);

  // Optional --check-secrets queries key presence without printing any secret value.
  const secretCalls: Array<{ bin: string; args: string[] }> = [];
  const secretOutput = await runServerMigrate({
    moduleRoots,
    deployConfig,
    localDbPath: pcDbPath,
    apply: false,
    checkSecrets: true,
    run: async (bin, args) => {
      secretCalls.push({ bin, args });
      return {
        stdout: 'modules.alpha.apiKey=present\nmodules.beta.nested.token=missing\nmodules.mail.accounts=missing\n',
        stderr: '',
        code: 0,
      };
    },
  });
  assert.equal(secretCalls.length, 1);
  assert.equal(secretCalls[0]?.bin, 'ssh');
  assert.match(secretOutput, /modules\.alpha\.apiKey: present/);
  assert.match(secretOutput, /modules\.beta\.nested\.token: missing/);
  assert.match(secretOutput, /modules\.mail\.accounts: missing/);
});

void test('discoverLocalDatabases and discoverRequiredSecretKeys detect expected files and keys', async (t) => {
  const { pcDbPath, moduleRoots } = createFixtureDirs(t);
  const dbs = discoverLocalDatabases(pcDbPath);
  assert.equal(dbs.corePath, pcDbPath);
  assert.deepEqual(
    dbs.modules.map((m) => m.relPath),
    ['modules/notes.db'],
  );

  const keys = await discoverRequiredSecretKeys(moduleRoots, ['alpha', 'mail']);
  assert.deepEqual(keys, ['modules.alpha.apiKey', 'modules.mail.accounts']);
});

void test('apply runs decision 1 argv order, swaps server DBs via applyPendingRestore, and leaves PC state byte-identical', async (t) => {
  const { pcStateDir, pcDbPath, serverStateDir, serverDbPath, moduleRoots, deployConfig } = createFixtureDirs(t);
  const pcHashesBefore = snapshotTreeHashes(pcStateDir);

  const calls: Array<{ bin: string; args: string[] }> = [];
  let restoreError: unknown = null;

  const run: DeployRun = async (bin, args): Promise<DeployRunResult> => {
    calls.push({ bin, args });

    if (bin === 'curl') {
      return { stdout: '{"result":{"data":{"status":"ok"}}}', stderr: '', code: 0 };
    }
    if (bin === 'systemctl') {
      return { stdout: '', stderr: '', code: 0 };
    }
    if (bin === 'rsync') {
      const stageSrc = args.at(-2)?.replace(/\/$/, '') ?? '';
      const partialDest = join(serverStateDir, 'restore-pending.partial');
      rmSync(partialDest, { recursive: true, force: true });
      cpSync(stageSrc, partialDest, { recursive: true });
      return { stdout: '', stderr: '', code: 0 };
    }
    if (bin === 'ssh') {
      const cmd = args.at(-1) ?? '';
      if (cmd.includes('restore-pending.partial') && cmd.includes('last-migrate-manifest.json')) {
        const partialDir = join(serverStateDir, 'restore-pending.partial');
        const pendingDir = join(serverStateDir, 'restore-pending');
        if (existsSync(pendingDir)) {
          return { stdout: '', stderr: 'Refusing to overwrite existing restore-pending', code: 1 };
        }
        const manifestDest = join(serverStateDir, 'last-migrate-manifest.json');
        cpSync(join(partialDir, 'manifest.json'), manifestDest);
        chmodSync(manifestDest, 0o600);
        renameSync(partialDir, pendingDir);
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd.includes('hub.pid')) {
        try {
          await applyPendingRestore({ dbPath: serverDbPath });
        } catch (err) {
          restoreError = err;
        }
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd.includes('/trpc/health')) {
        return { stdout: '{"result":{"data":{"ok":true}}}', stderr: '', code: 0 };
      }
      if (cmd.includes('last-migrate-manifest.json') && cmd.includes('verifyReplicaDatabases')) {
        try {
          await verifyMigratedState(serverStateDir, join(serverStateDir, 'last-migrate-manifest.json'));
          return { stdout: 'verified:2\n', stderr: '', code: 0 };
        } catch (err) {
          return {
            stdout: '',
            stderr: err instanceof Error ? err.message : 'verify failed',
            code: 1,
          };
        }
      }
    }
    return { stdout: '', stderr: '', code: 0 };
  };

  const output = await runServerMigrate({
    moduleRoots,
    deployConfig,
    localDbPath: pcDbPath,
    localPort: 4180,
    apply: true,
    pollAttempts: 2,
    pollDelayMs: 0,
    sleep: async () => {},
    run,
  });

  assert.equal(restoreError, null);
  assert.match(output, /Snapshot: 2 database\(s\)/);
  assert.match(output, /Verified: 2 database\(s\) match manifest/);

  // Exact argv order from decision 1
  assert.equal(calls.length, 7);
  assert.equal(calls[0]?.bin, 'curl');
  assert.match(calls[0]?.args.at(-1) ?? '', /http:\/\/127\.0\.0\.1:4180\/trpc\/backup\.run/);
  assert.deepEqual(calls[1], { bin: 'systemctl', args: ['--user', 'stop', 'hub.service'] });
  assert.equal(calls[2]?.bin, 'rsync');
  assert.equal(calls[2]?.args.at(-1), 'hub@192.0.2.10:.local/state/hub/restore-pending.partial/');
  assert.equal(calls[3]?.bin, 'ssh');
  assert.match(
    calls[3]?.args.at(-1) ?? '',
    /mv "\$STATE_DIR\/restore-pending\.partial" "\$STATE_DIR\/restore-pending"/,
  );
  assert.equal(calls[4]?.bin, 'ssh');
  assert.match(calls[4]?.args.at(-1) ?? '', /hub\.pid/);
  assert.equal(calls[5]?.bin, 'ssh');
  assert.match(calls[5]?.args.at(-1) ?? '', /Authorization: Bearer \$\(cat "\$HOME\/\.local\/state\/hub\/host\.token"/);
  assert.equal(calls[6]?.bin, 'ssh');
  assert.match(calls[6]?.args.at(-1) ?? '', /verifyReplicaDatabases/);

  // PC state dir must be byte-identical
  const pcHashesAfter = snapshotTreeHashes(pcStateDir);
  assert.deepEqual(pcHashesAfter, pcHashesBefore);

  // Server state dir now holds migrated data and pre-swap backup
  assert.deepEqual(readRowValues(serverDbPath, 'notes'), ['pc-note-1']);
  assert.deepEqual(readRowValues(join(serverStateDir, 'modules', 'notes.db'), 'module_items'), ['pc-item-1']);
  assert.equal(existsSync(join(serverStateDir, 'restore-pending')), false);
  assert.equal(existsSync(join(serverStateDir, 'backups')), true);
});

void test('corrupt copy fails applyPendingRestore without swapping live target and exits with failback text', async (t) => {
  const { pcDbPath, serverStateDir, serverDbPath, moduleRoots, deployConfig } = createFixtureDirs(t);
  const serverHubHashBefore = createHash('sha256').update(readFileSync(serverDbPath)).digest('hex');

  const run: DeployRun = async (bin, args): Promise<DeployRunResult> => {
    if (bin === 'curl') return { stdout: '{"result":{"data":{"status":"ok"}}}', stderr: '', code: 0 };
    if (bin === 'systemctl') return { stdout: '', stderr: '', code: 0 };
    if (bin === 'rsync') {
      const stageSrc = args.at(-2)?.replace(/\/$/, '') ?? '';
      const partialDest = join(serverStateDir, 'restore-pending.partial');
      rmSync(partialDest, { recursive: true, force: true });
      cpSync(stageSrc, partialDest, { recursive: true });
      // Corrupt the staged hub.db between snapshot and promote
      writeFileSync(join(partialDest, 'hub.db'), 'corrupt-sqlite-bytes');
      return { stdout: '', stderr: '', code: 0 };
    }
    if (bin === 'ssh') {
      const cmd = args.at(-1) ?? '';
      if (cmd.includes('restore-pending.partial') && cmd.includes('last-migrate-manifest.json')) {
        const partialDir = join(serverStateDir, 'restore-pending.partial');
        const pendingDir = join(serverStateDir, 'restore-pending');
        const manifestDest = join(serverStateDir, 'last-migrate-manifest.json');
        cpSync(join(partialDir, 'manifest.json'), manifestDest);
        renameSync(partialDir, pendingDir);
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd.includes('hub.pid')) {
        // Simulate server boot rejecting corrupt restore-pending and continuing on previous DB
        try {
          await applyPendingRestore({ dbPath: serverDbPath });
        } catch {
          // Expected integrity failure leaves restore-pending untouched and live DB intact
        }
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd.includes('/trpc/health')) {
        return { stdout: '{"result":{"data":{"ok":true}}}', stderr: '', code: 0 };
      }
      if (cmd.includes('last-migrate-manifest.json') && cmd.includes('verifyReplicaDatabases')) {
        try {
          await verifyMigratedState(serverStateDir, join(serverStateDir, 'last-migrate-manifest.json'));
          return { stdout: 'verified:2\n', stderr: '', code: 0 };
        } catch (err) {
          return { stdout: '', stderr: err instanceof Error ? err.message : 'verify failed', code: 1 };
        }
      }
    }
    return { stdout: '', stderr: '', code: 0 };
  };

  await assert.rejects(
    runServerMigrate({
      moduleRoots,
      deployConfig,
      localDbPath: pcDbPath,
      apply: true,
      pollAttempts: 1,
      pollDelayMs: 0,
      sleep: async () => {},
      run,
    }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Pending restore directory still exists/);
      assert.ok(err.message.includes(FAILBACK_STEPS));
      return true;
    },
  );

  // Live server hub.db was never swapped
  const serverHubHashAfter = createHash('sha256').update(readFileSync(serverDbPath)).digest('hex');
  assert.equal(serverHubHashAfter, serverHubHashBefore);
  assert.deepEqual(readRowValues(serverDbPath, 'notes'), ['server-old-note']);
});

void test('health poll failure includes remote log tail and failback text', async (t) => {
  const { pcDbPath, moduleRoots, deployConfig } = createFixtureDirs(t);

  const run: DeployRun = async (bin, args): Promise<DeployRunResult> => {
    if (bin === 'curl') return { stdout: '{"result":{"data":{"status":"ok"}}}', stderr: '', code: 0 };
    if (bin === 'ssh') {
      const cmd = args.at(-1) ?? '';
      if (cmd.includes('/trpc/health')) {
        return { stdout: '', stderr: 'curl: (7) Failed to connect', code: 7 };
      }
      if (cmd.includes('tail -n 30')) {
        return { stdout: 'Error: listen EADDRINUSE\nlast-log-line\n', stderr: '', code: 0 };
      }
    }
    return { stdout: '', stderr: '', code: 0 };
  };

  await assert.rejects(
    runServerMigrate({
      moduleRoots,
      deployConfig,
      localDbPath: pcDbPath,
      apply: true,
      pollAttempts: 2,
      pollDelayMs: 0,
      sleep: async () => {},
      run,
    }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /last-log-line/);
      assert.ok(err.message.includes(FAILBACK_STEPS));
      return true;
    },
  );
});
