import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  parseDeployConfig,
  parseTarget,
  runServerDeploy,
  runServerRollback,
  type DeployRun,
  type DeployRunResult,
} from './server-deployer.ts';

const bootTemplate = readFileSync(new URL('./phone/boot-start.sh', import.meta.url), 'utf8');

function createFixtureRepo(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-server-deploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const localRoot = join(dir, 'extra-one');
  const installedRoot = join(dir, 'extra-two');

  mkdirSync(join(repo, 'apps/server/src'), { recursive: true });
  mkdirSync(join(repo, 'apps/web/src/paraglide'), { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(repo, 'apps/web/messages'), { recursive: true });
  mkdirSync(join(repo, 'apps/web/dist/assets'), { recursive: true });
  mkdirSync(join(localRoot, 'alpha'), { recursive: true });
  mkdirSync(join(installedRoot, 'beta'), { recursive: true });

  writeFileSync(join(repo, 'package.json'), '{"name":"hub"}\n');
  writeFileSync(join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  writeFileSync(join(repo, 'tsconfig.base.json'), '{}\n');
  writeFileSync(join(repo, 'apps/server/src/index.ts'), 'console.log("hub");\n');
  writeFileSync(join(repo, 'apps/web/index.html'), '<html></html>\n');
  writeFileSync(join(repo, 'apps/web/package.json'), '{"name":"@hub/web"}\n');
  writeFileSync(join(repo, 'apps/web/vite.config.ts'), 'export default {};\n');
  writeFileSync(join(repo, 'apps/web/src/main.tsx'), 'export {};\n');
  writeFileSync(join(repo, 'apps/web/messages/it.json'), '{}\n');
  writeFileSync(join(localRoot, 'alpha/server.ts'), 'export default {};\n');
  writeFileSync(join(localRoot, 'alpha/ui.tsx'), 'export default {};\n');
  writeFileSync(join(installedRoot, 'beta/server.ts'), 'export default {};\n');

  const past = new Date(Date.now() - 60_000);
  for (const file of [
    join(repo, 'package.json'),
    join(repo, 'pnpm-workspace.yaml'),
    join(repo, 'pnpm-lock.yaml'),
    join(repo, 'tsconfig.base.json'),
    join(repo, 'apps/server/src/index.ts'),
    join(repo, 'apps/web/index.html'),
    join(repo, 'apps/web/package.json'),
    join(repo, 'apps/web/vite.config.ts'),
    join(repo, 'apps/web/src/main.tsx'),
    join(repo, 'apps/web/messages/it.json'),
    join(localRoot, 'alpha/server.ts'),
    join(localRoot, 'alpha/ui.tsx'),
    join(installedRoot, 'beta/server.ts'),
  ]) {
    utimesSync(file, past, past);
  }

  const distHtml = join(repo, 'apps/web/dist/index.html');
  writeFileSync(distHtml, '<!doctype html><html></html>\n');
  const now = new Date();
  utimesSync(distHtml, now, now);

  return { dir, repo, moduleRoots: [localRoot, installedRoot] as const };
}

void test('parseTarget validates user, host and port', () => {
  assert.deepEqual(parseTarget('hub@192.0.2.10:8022', 8022), {
    user: 'hub',
    host: '192.0.2.10',
    port: 8022,
    destination: 'hub@192.0.2.10',
  });
  assert.deepEqual(parseTarget('hub@192.0.2.10', 8022), {
    user: 'hub',
    host: '192.0.2.10',
    port: 8022,
    destination: 'hub@192.0.2.10',
  });
  for (const invalid of ['', '192.0.2.10', '-bad@192.0.2.10', 'hub@-bad', 'hub@192.0.2.10:0', 'hub@192.0.2.10:70000']) {
    assert.throws(() => parseTarget(invalid, 8022), /target/i);
  }
});

void test('parseDeployConfig reads deploy section and rejects invalid values', () => {
  assert.deepEqual(
    parseDeployConfig({
      deploy: { kind: 'termux', target: 'hub@192.0.2.10:8022', remoteDir: 'hub', modules: ['alpha'], healthPort: 4180 },
    }),
    { kind: 'termux', target: 'hub@192.0.2.10:8022', remoteDir: 'hub', modules: ['alpha'], healthPort: 4180 },
  );
  assert.equal(parseDeployConfig({}), null);
  assert.throws(() => parseDeployConfig({ deploy: { kind: 'unknown', target: 'hub@192.0.2.10' } }), /kind/i);
  assert.throws(
    () => parseDeployConfig({ deploy: { target: 'hub@192.0.2.10', remoteDir: '../escape' } }),
    /remoteDir/i,
  );
  // The deploy removes and renames this folder, so it cannot be the home itself.
  assert.throws(() => parseDeployConfig({ deploy: { target: 'hub@192.0.2.10', remoteDir: '.' } }), /remoteDir/i);
});

void test('refuses dirty tree, missing dist, stale web source, stale module file, and missing UI module', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const cleanRun: DeployRun = async () => ({ stdout: '', stderr: '', code: 0 });
  const base = {
    repo,
    moduleRoots,
    bootTemplate,
    deployConfig: {
      kind: 'termux' as const,
      target: 'hub@192.0.2.10:8022',
      remoteDir: 'hub',
      modules: ['alpha'],
      healthPort: 4180,
    },
    apply: false,
    run: cleanRun,
  };

  // Dirty git tree
  await assert.rejects(
    runServerDeploy({
      ...base,
      run: async () => ({ stdout: ' M apps/server/src/index.ts\n', stderr: '', code: 0 }),
    }),
    /dirty/i,
  );

  // Module with ui.tsx omitted from configured deploy.modules
  await assert.rejects(
    runServerDeploy({
      ...base,
      deployConfig: { ...base.deployConfig, modules: ['beta'] },
    }),
    /alpha/,
  );

  // Unknown module in deploy.modules
  await assert.rejects(
    runServerDeploy({
      ...base,
      deployConfig: { ...base.deployConfig, modules: ['alpha', 'missing'] },
    }),
    /missing/,
  );

  // Stale dist when web source is newer
  const newer = new Date(Date.now() + 60_000);
  utimesSync(join(repo, 'apps/web/src/main.tsx'), newer, newer);
  await assert.rejects(runServerDeploy(base), /stale/i);
  const older = new Date(Date.now() - 60_000);
  utimesSync(join(repo, 'apps/web/src/main.tsx'), older, older);

  // Stale dist when chosen module is newer
  utimesSync(join(moduleRoots[0], 'alpha/ui.tsx'), newer, newer);
  await assert.rejects(runServerDeploy(base), /stale/i);

  // Missing dist
  rmSync(join(repo, 'apps/web/dist/index.html'));
  await assert.rejects(runServerDeploy(base), /apps\/web\/dist/);
});

void test('preview lists exact files, modules and commands without remote calls; HUB_SERVER overrides target', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const calls: Array<{ bin: string; args: string[] }> = [];
  const run: DeployRun = async (bin, args) => {
    calls.push({ bin, args });
    return { stdout: '', stderr: '', code: 0 };
  };

  const output = await runServerDeploy({
    repo,
    moduleRoots,
    bootTemplate,
    deployConfig: {
      kind: 'termux',
      target: 'hub@192.0.2.10:8022',
      remoteDir: 'hub',
      modules: ['alpha', 'beta'],
      healthPort: 4180,
    },
    envTarget: 'other@192.0.2.20:2222',
    apply: false,
    run,
  });

  assert.deepEqual(calls, [{ bin: 'git', args: ['status', '--porcelain'] }]);
  assert.match(output, /Preview: no files or remote processes changed/);
  assert.match(output, /Target: other@192\.0\.2\.20 \(port 2222, kind termux\)/);
  assert.match(output, /Modules: alpha, beta/);
  assert.match(output, /apps\/server\//);
  assert.match(output, /apps\/web\/dist\//);
  assert.match(output, /\.termux\/boot\/start\.sh/);
  assert.match(output, /\.local\/state\/hub\/hub-run\.sh/);
  assert.match(output, /hub-run\.sh/);
  assert.match(output, /--config\.confirmModulesPurge=false/);
});

void test('apply runs exact argv sequence, skips pnpm install when lockfile matches, and reports log tail on health failure', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const lockHash = createHash('sha256')
    .update(readFileSync(join(repo, 'pnpm-lock.yaml')))
    .digest('hex');

  function makeHarness(opts: { remoteLockHash: string; failHealth?: boolean; headSha?: string }) {
    const calls: Array<{ bin: string; args: string[]; cwd?: string }> = [];
    let bootContent = '';
    let supervisorContent = '';
    let buildIdContent = '';
    let buildIdArg = '';
    const run: DeployRun = async (bin, args, options): Promise<DeployRunResult> => {
      calls.push({ bin, args, cwd: options?.cwd });
      if (bin === 'git' && args[0] === 'rev-parse') {
        return { stdout: `${opts.headSha ?? 'abc123def456'}\n`, stderr: '', code: 0 };
      }
      if (bin === 'rsync') {
        const src = args.find((arg) => arg.endsWith('boot-start.sh'));
        if (src) bootContent = readFileSync(src, 'utf8');
        const supervisorSrc = args.find((arg) => arg.endsWith('hub-run.sh'));
        if (supervisorSrc) supervisorContent = readFileSync(supervisorSrc, 'utf8');
        const buildIdSrc = args.find((arg) => arg.endsWith('/build-id'));
        if (buildIdSrc) {
          buildIdArg = buildIdSrc;
          buildIdContent = readFileSync(buildIdSrc, 'utf8');
        }
      }
      if (bin === 'ssh') {
        const cmd = args.at(-1) ?? '';
        if (cmd.includes('cat "$HOME/hub.next/node_modules/.hub-installed-lock"')) {
          return { stdout: opts.remoteLockHash ? `${opts.remoteLockHash}  pnpm-lock.yaml\n` : '', stderr: '', code: 0 };
        }
        if (cmd.includes('/trpc/health')) {
          return opts.failHealth
            ? { stdout: '', stderr: 'curl: (7) Failed to connect', code: 7 }
            : { stdout: '{"result":{"data":{"ok":true}}}', stderr: '', code: 0 };
        }
        if (cmd.includes('/trpc/settings.modules')) {
          return {
            stdout: JSON.stringify({ result: { data: [{ name: 'alpha', kind: 'private', status: 'on' }] } }),
            stderr: '',
            code: 0,
          };
        }
        if (cmd.includes('tail -n 30')) {
          return { stdout: 'Error: listen EADDRINUSE\nlast-log-line\n', stderr: '', code: 0 };
        }
      }
      return { stdout: '', stderr: '', code: 0 };
    };
    return {
      calls,
      getBootContent: () => bootContent,
      getSupervisorContent: () => supervisorContent,
      getBuildIdContent: () => buildIdContent,
      getBuildIdArg: () => buildIdArg,
      run,
    };
  }

  // 1. Remote lockfile differs -> runs pnpm install with --config.confirmModulesPurge=false
  const changed = makeHarness({ remoteLockHash: '0'.repeat(64), headSha: 'cafe1234beef' });
  await runServerDeploy({
    repo,
    moduleRoots,
    bootTemplate,
    deployConfig: {
      kind: 'termux',
      target: 'hub@192.0.2.10:8022',
      remoteDir: 'hub',
      modules: ['alpha'],
      healthPort: 4180,
    },
    apply: true,
    pollAttempts: 2,
    pollDelayMs: 0,
    sleep: async () => {},
    run: changed.run,
  });

  const sshTransport = 'ssh -p 8022 -o BatchMode=yes';
  assert.deepEqual(
    changed.calls.map((c) => [c.bin, c.args[0]]),
    [
      ['git', 'status'],
      ['ssh', '-p'],
      ['ssh', '-p'],
      ['rsync', '-az'],
      ['git', 'rev-parse'],
      ['rsync', '-az'],
      ['rsync', '-az'],
      ['rsync', '-az'],
      ['ssh', '-p'],
      ['rsync', '-az'],
      ['ssh', '-p'],
      ['ssh', '-p'],
      ['rsync', '-az'],
      ['rsync', '-az'],
      ['ssh', '-p'],
      ['ssh', '-p'],
      ['ssh', '-p'],
      ['ssh', '-p'],
      ['ssh', '-p'],
      ['ssh', '-p'],
      ['ssh', '-p'],
    ],
  );
  assert.deepEqual(changed.calls[0], { bin: 'git', args: ['status', '--porcelain'], cwd: repo });
  assert.deepEqual(changed.calls[3]?.args, [
    '-az',
    '--delete',
    '--exclude=node_modules',
    '-e',
    sshTransport,
    `${join(repo, 'apps/server')}/`,
    'hub@192.0.2.10:hub.next/apps/server/',
  ]);
  assert.deepEqual(changed.calls[4], {
    bin: 'git',
    args: ['rev-parse', '--short=12', 'HEAD'],
    cwd: repo,
  });
  assert.equal(changed.getBuildIdContent(), 'cafe1234beef\n');
  assert.deepEqual(changed.calls[5]?.args, [
    '-az',
    '--relative',
    '-e',
    sshTransport,
    `${repo}/./package.json`,
    `${repo}/./pnpm-workspace.yaml`,
    `${repo}/./pnpm-lock.yaml`,
    `${repo}/./tsconfig.base.json`,
    `${repo}/./apps/web/package.json`,
    changed.getBuildIdArg(),
    'hub@192.0.2.10:hub.next/',
  ]);
  assert.match(changed.getBuildIdArg(), /\/\.\/build-id$/);
  assert.deepEqual(changed.calls[6]?.args, [
    '-az',
    '--delete',
    '-e',
    sshTransport,
    `${join(repo, 'apps/web/dist')}/`,
    'hub@192.0.2.10:hub.next/apps/web/dist/',
  ]);
  assert.deepEqual(changed.calls[7]?.args, [
    '-az',
    '--delete',
    '--exclude=node_modules',
    '-e',
    sshTransport,
    `${join(repo, 'scripts')}/`,
    'hub@192.0.2.10:hub.next/scripts/',
  ]);
  assert.deepEqual(changed.calls[9]?.args, [
    '-az',
    '--delete',
    '--exclude=node_modules',
    '--exclude=.git',
    '--exclude=*.db*',
    '--exclude=*.local.*',
    '--exclude=paths.local.json',
    '--exclude=e2e',
    '-e',
    sshTransport,
    `${join(moduleRoots[0], 'alpha')}/`,
    'hub@192.0.2.10:hub.next/extra-one/alpha/',
  ]);
  assert.match(changed.calls[11]?.args.at(-1) ?? '', /mkdir -p "\$HOME\/\.termux\/boot" "\$HOME\/\.local\/state\/hub"/);
  assert.equal(changed.calls[12]?.args.includes('--chmod=Fu+rwx'), true);
  assert.match(changed.getBootContent(), /setsid/);
  assert.match(changed.getBootContent(), /hub-run\.sh/);
  assert.match(changed.getBootContent(), /exec "\$@"/);
  assert.match(changed.getBootContent(), /\$HOME\/hub\/apps\/server\/src\/index\.ts/);

  assert.equal(changed.calls[13]?.args.includes('--chmod=Fu+rwx'), true);
  assert.equal(changed.calls[13]?.args.at(-1), 'hub@192.0.2.10:.local/state/hub/hub-run.sh.next');
  assert.match(changed.getSupervisorContent(), /HUB_SUPERVISED=1/);

  const installCmd = changed.calls[10]?.args.at(-1) ?? '';
  assert.match(
    installCmd,
    /pnpm install --prod --frozen-lockfile --ignore-scripts --config\.confirmModulesPurge=false/,
  );

  const [stopCmd = '', localFilesCmd = '', swapCmd = '', startCmd = ''] = changed.calls
    .slice(15, 19)
    .map((c) => c.args.at(-1) ?? '');
  // The supervisor restarts whatever dies, so it is told which process is meant to stay down before the kill.
  assert.ok(stopCmd.indexOf('"$PID_FILE.stop"') > 0);
  assert.ok(stopCmd.indexOf('"$PID_FILE.stop"') < stopCmd.indexOf('kill "$OLD_PID"'));
  assert.match(localFilesCmd, /paths\.local\.json/);
  assert.match(swapCmd, /mv "\$NEXT" "\$LIVE"/);
  assert.match(changed.getBootContent(), /> "\$PID_FILE\.stop"/);
  assert.match(startCmd, /setsid/);
  assert.match(startCmd, /hub-run\.sh/);
  assert.match(startCmd, /exec "\$@"/);
  assert.match(startCmd, /< \/dev\/null/);
  for (const cmd of [stopCmd, startCmd]) assert.equal(cmd.includes('pkill') || cmd.includes('killall'), false);

  const healthCmd = changed.calls[19]?.args.at(-1) ?? '';
  assert.match(healthCmd, /http:\/\/127\.0\.0\.1:4180\/trpc\/health/);
  assert.match(healthCmd, /Authorization: Bearer \$\(cat "\$HOME\/\.local\/state\/hub\/host\.token"/);

  const moduleStatesCmd = changed.calls[20]?.args.at(-1) ?? '';
  assert.match(moduleStatesCmd, /http:\/\/127\.0\.0\.1:4180\/trpc\/settings\.modules/);
  assert.match(moduleStatesCmd, /Authorization: Bearer \$\(cat "\$HOME\/\.local\/state\/hub\/host\.token"/);

  // 2. Remote lockfile matches -> pnpm install skipped
  const unchanged = makeHarness({ remoteLockHash: lockHash });
  await runServerDeploy({
    repo,
    moduleRoots,
    bootTemplate,
    deployConfig: {
      kind: 'termux',
      target: 'hub@192.0.2.10:8022',
      remoteDir: 'hub',
      modules: ['alpha'],
      healthPort: 4180,
    },
    apply: true,
    pollAttempts: 1,
    pollDelayMs: 0,
    sleep: async () => {},
    run: unchanged.run,
  });
  assert.equal(
    unchanged.calls.some((c) => c.bin === 'ssh' && (c.args.at(-1) ?? '').includes('pnpm install')),
    false,
  );

  // 3. Health poll fails -> includes last log lines
  const failed = makeHarness({ remoteLockHash: lockHash, failHealth: true });
  await assert.rejects(
    runServerDeploy({
      repo,
      moduleRoots,
      bootTemplate,
      deployConfig: {
        kind: 'termux',
        target: 'hub@192.0.2.10:8022',
        remoteDir: 'hub',
        modules: ['alpha'],
        healthPort: 4180,
      },
      apply: true,
      pollAttempts: 2,
      pollDelayMs: 0,
      sleep: async () => {},
      run: failed.run,
    }),
    /last-log-line/,
  );
});

void test('preview lists one install command per module with dependencies and rejects missing module lockfile', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  writeFileSync(join(moduleRoots[0], 'alpha/package.json'), '{"dependencies":{"linkedom":"^0.18.0"}}\n');
  writeFileSync(join(moduleRoots[0], 'alpha/pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  writeFileSync(join(moduleRoots[1], 'beta/package.json'), '{"dependencies":{}}\n');
  const newer = new Date(Date.now() + 10_000);
  utimesSync(join(repo, 'apps/web/dist/index.html'), newer, newer);

  const calls: Array<{ bin: string; args: string[] }> = [];
  const run: DeployRun = async (bin, args) => {
    calls.push({ bin, args });
    return { stdout: '', stderr: '', code: 0 };
  };

  const output = await runServerDeploy({
    repo,
    moduleRoots,
    bootTemplate,
    deployConfig: {
      kind: 'termux',
      target: 'hub@192.0.2.10:8022',
      remoteDir: 'hub',
      modules: ['alpha', 'beta'],
      healthPort: 4180,
    },
    apply: false,
    run,
  });

  assert.deepEqual(calls, [{ bin: 'git', args: ['status', '--porcelain'] }]);
  assert.match(
    output,
    /pnpm install --dir "\$HOME\/hub\.next\/extra-one\/alpha" --prod --ignore-scripts --frozen-lockfile --ignore-workspace --config\.confirmModulesPurge=false/,
  );
  assert.doesNotMatch(output, /pnpm install --dir "\$HOME\/hub\.next\/extra-two\/beta"/);
  assert.match(output, /\/trpc\/settings\.modules/);

  rmSync(join(moduleRoots[0], 'alpha/pnpm-lock.yaml'));
  await assert.rejects(
    runServerDeploy({
      repo,
      moduleRoots,
      bootTemplate,
      deployConfig: {
        kind: 'termux',
        target: 'hub@192.0.2.10:8022',
        remoteDir: 'hub',
        modules: ['alpha', 'beta'],
        healthPort: 4180,
      },
      apply: false,
      run,
    }),
    /pnpm-lock\.yaml/,
  );
});

void test('apply runs module pnpm install only when module lock hash differs and checks remote hash before rsync', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  writeFileSync(join(moduleRoots[0], 'alpha/package.json'), '{"dependencies":{"linkedom":"^0.18.0"}}\n');
  writeFileSync(join(moduleRoots[0], 'alpha/pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# alpha\n');
  mkdirSync(join(moduleRoots[1], 'gamma'), { recursive: true });
  writeFileSync(join(moduleRoots[1], 'gamma/server.ts'), 'export default {};\n');
  writeFileSync(join(moduleRoots[1], 'gamma/package.json'), '{"dependencies":{"youtubei.js":"^1.0.0"}}\n');
  writeFileSync(join(moduleRoots[1], 'gamma/pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# gamma\n');
  const newer = new Date(Date.now() + 10_000);
  utimesSync(join(repo, 'apps/web/dist/index.html'), newer, newer);

  const rootLockHash = createHash('sha256')
    .update(readFileSync(join(repo, 'pnpm-lock.yaml')))
    .digest('hex');
  const alphaLockHash = createHash('sha256')
    .update(readFileSync(join(moduleRoots[0], 'alpha/pnpm-lock.yaml')))
    .digest('hex');

  const calls: Array<{ bin: string; args: string[] }> = [];
  const run: DeployRun = async (bin, args) => {
    calls.push({ bin, args });
    if (bin === 'git' && args[0] === 'rev-parse') {
      return { stdout: 'abc123def456\n', stderr: '', code: 0 };
    }
    if (bin === 'ssh') {
      const cmd = args.at(-1) ?? '';
      if (cmd.includes('cat "$HOME/hub.next/extra-one/alpha/node_modules/.hub-installed-lock"')) {
        return { stdout: `${alphaLockHash}  pnpm-lock.yaml\n`, stderr: '', code: 0 };
      }
      if (cmd.includes('cat "$HOME/hub.next/extra-two/gamma/node_modules/.hub-installed-lock"')) {
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd.includes('cat "$HOME/hub.next/node_modules/.hub-installed-lock"')) {
        return { stdout: `${rootLockHash}  pnpm-lock.yaml\n`, stderr: '', code: 0 };
      }
      if (cmd.includes('/trpc/health')) {
        return { stdout: '{"result":{"data":{"ok":true}}}', stderr: '', code: 0 };
      }
      if (cmd.includes('/trpc/settings.modules')) {
        return {
          stdout: JSON.stringify({
            result: {
              data: [
                { name: 'alpha', kind: 'private', status: 'on' },
                { name: 'gamma', kind: 'private', status: 'on' },
              ],
            },
          }),
          stderr: '',
          code: 0,
        };
      }
    }
    return { stdout: '', stderr: '', code: 0 };
  };

  const output = await runServerDeploy({
    repo,
    moduleRoots,
    bootTemplate,
    deployConfig: {
      kind: 'termux',
      target: 'hub@192.0.2.10:8022',
      remoteDir: 'hub',
      modules: ['alpha', 'gamma'],
      healthPort: 4180,
    },
    apply: true,
    pollAttempts: 1,
    pollDelayMs: 0,
    sleep: async () => {},
    run,
  });

  const alphaPrepIdx = calls.findIndex(
    (c) => c.bin === 'ssh' && (c.args.at(-1) ?? '').includes('extra-one/alpha/node_modules/.hub-installed-lock'),
  );
  const alphaRsyncIdx = calls.findIndex((c) => c.bin === 'rsync' && c.args.some((a) => a.includes('extra-one/alpha/')));
  assert.ok(alphaPrepIdx >= 0 && alphaRsyncIdx > alphaPrepIdx);

  const installCalls = calls.filter((c) => c.bin === 'ssh' && (c.args.at(-1) ?? '').includes('pnpm install'));
  assert.equal(installCalls.length, 1);
  assert.equal(
    installCalls[0]?.args.at(-1),
    'rm -f "$HOME/hub.next/extra-two/gamma/node_modules/.hub-installed-lock" && pnpm install --dir "$HOME/hub.next/extra-two/gamma" --prod --ignore-scripts --frozen-lockfile --ignore-workspace --config.confirmModulesPurge=false && sha256sum < "$HOME/hub.next/extra-two/gamma/pnpm-lock.yaml" > "$HOME/hub.next/extra-two/gamma/node_modules/.hub-installed-lock"',
  );
  assert.match(output, /Module install \(alpha\): skipped pnpm install/);
  assert.match(output, /Module install \(gamma\): ran pnpm install/);
});

void test('apply fails when a deployed module is failed, allows off other-node modules, and rejects malformed states', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const rootLockHash = createHash('sha256')
    .update(readFileSync(join(repo, 'pnpm-lock.yaml')))
    .digest('hex');

  function makeStateHarness(stateResult: string): DeployRun {
    return async (bin, args) => {
      if (bin === 'git' && args[0] === 'rev-parse') return { stdout: 'abc123def456\n', stderr: '', code: 0 };
      if (bin === 'ssh') {
        const cmd = args.at(-1) ?? '';
        if (cmd.includes('cat "$HOME/hub.next/node_modules/.hub-installed-lock"'))
          return { stdout: `${rootLockHash}  pnpm-lock.yaml\n`, stderr: '', code: 0 };
        if (cmd.includes('/trpc/health')) return { stdout: '{"result":{"data":{"ok":true}}}', stderr: '', code: 0 };
        if (cmd.includes('/trpc/settings.modules')) return { stdout: stateResult, stderr: '', code: 0 };
      }
      return { stdout: '', stderr: '', code: 0 };
    };
  }

  const baseConfig = {
    kind: 'termux' as const,
    target: 'hub@192.0.2.10:8022',
    remoteDir: 'hub',
    modules: ['alpha', 'beta'],
    healthPort: 4180,
  };

  // Deployed module failed -> apply exits with error naming it
  await assert.rejects(
    runServerDeploy({
      repo,
      moduleRoots,
      bootTemplate,
      deployConfig: baseConfig,
      apply: true,
      pollAttempts: 1,
      pollDelayMs: 0,
      sleep: async () => {},
      run: makeStateHarness(
        JSON.stringify({
          result: {
            data: [
              { name: 'alpha', kind: 'private', status: 'failed' },
              { name: 'beta', kind: 'private', status: 'on' },
            ],
          },
        }),
      ),
    }),
    /Deployed module\(s\) failed to load on server: alpha$/,
  );

  // Desktop-only module off/other-node + undeployed failed module -> allowed
  const okOutput = await runServerDeploy({
    repo,
    moduleRoots,
    bootTemplate,
    deployConfig: baseConfig,
    apply: true,
    pollAttempts: 1,
    pollDelayMs: 0,
    sleep: async () => {},
    run: makeStateHarness(
      JSON.stringify({
        result: {
          data: [
            { name: 'alpha', kind: 'private', status: 'on' },
            { name: 'beta', kind: 'private', status: 'off', reason: 'other-node' },
            { name: 'other', kind: 'private', status: 'failed' },
          ],
        },
      }),
    ),
  });
  assert.match(okOutput, /Modules state: OK \(alpha, beta\)/);

  // Malformed JSON -> explicit error
  await assert.rejects(
    runServerDeploy({
      repo,
      moduleRoots,
      bootTemplate,
      deployConfig: baseConfig,
      apply: true,
      pollAttempts: 1,
      pollDelayMs: 0,
      sleep: async () => {},
      run: makeStateHarness('not-json'),
    }),
    /settings\.modules/,
  );

  // Missing system programs warn and still finish with success
  const warnOutput = await runServerDeploy({
    repo,
    moduleRoots,
    bootTemplate,
    deployConfig: baseConfig,
    apply: true,
    pollAttempts: 1,
    pollDelayMs: 0,
    sleep: async () => {},
    run: makeStateHarness(
      JSON.stringify({
        result: {
          data: [
            { name: 'alpha', kind: 'private', status: 'on', missingTools: ['pdftotext'] },
            { name: 'beta', kind: 'private', status: 'on' },
            { name: 'audio', kind: 'public', status: 'on', missingTools: ['pw-dump'] },
            { name: 'other', kind: 'private', status: 'on', missingTools: ['ignored-tool'] },
          ],
        },
      }),
    ),
  });
  assert.match(warnOutput, /alpha: missing program pdftotext/);
  assert.match(warnOutput, /audio: missing program pw-dump/);
  assert.doesNotMatch(warnOutput, /ignored-tool/);
  assert.match(warnOutput, /Modules state: OK \(alpha, beta\)/);

  // Malformed missingTools -> explicit error
  await assert.rejects(
    runServerDeploy({
      repo,
      moduleRoots,
      bootTemplate,
      deployConfig: baseConfig,
      apply: true,
      pollAttempts: 1,
      pollDelayMs: 0,
      sleep: async () => {},
      run: makeStateHarness(
        JSON.stringify({
          result: {
            data: [{ name: 'alpha', kind: 'private', status: 'on', missingTools: [123] }],
          },
        }),
      ),
    }),
    /settings\.modules/,
  );
});

// A phone in a temp folder: the remote commands and the boot script really run there with `sh`. Everything that could
// reach this PC (start, Termux tools, daemons) is a stub first in PATH, and rsync copies into the folder.
function createPhone(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hub-deploy-phone-'));
  // A detached start stub may still be writing.
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('pnpm', '[ ! -e "$HOME/offline" ] || exit 1\n[ "$2" != --dir ] || cd "$3"\nmkdir -p node_modules');
  // Stands for the started Hub: records what it was started with.
  const started = 'echo "$*" > "$HOME/started.tmp"\nmv "$HOME/started.tmp" "$HOME/started"';
  stub('setsid', started);
  stub('nohup', started);
  for (const name of ['node', 'sshd', 'termux-wake-lock', 'pgrep', 'syncthing']) stub(name, 'exit 0');
  const env = { HOME: home, PREFIX: join(home, 'prefix'), PATH: `${bin}:/usr/bin:/bin` };
  const sh = (command: string) => spawnSync('sh', ['-c', command], { env, encoding: 'utf8', timeout: 30_000 });
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), content);
  };
  const read = (path: string) => readFileSync(join(home, path), 'utf8');
  const has = (path: string) => existsSync(join(home, path));
  const tree = (path: string) =>
    readdirSync(join(home, path), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .toSorted()
      .map((file) => [file, readFileSync(file, 'utf8')]);
  // The start is detached, so it lands a moment after the command that asked for it.
  const waitStarted = async () => {
    for (let i = 0; i < 200 && !has('started'); i++) await delay(10);
    return read('started');
  };
  return { root: home, stub, sh, put, read, has, tree, waitStarted };
}

type Phone = ReturnType<typeof createPhone>;

function fakeRsync(phone: Phone, args: string[]): void {
  const transport = args.indexOf('-e');
  const sources = args.filter((arg, i) => !arg.startsWith('-') && i !== transport + 1 && i < args.length - 1);
  const dest = join(phone.root, (args.at(-1) ?? '').replace(/^[^:]+:/, ''));
  mkdirSync(args.at(-1)?.endsWith('/') ? dest : dirname(dest), { recursive: true });
  for (const source of sources) {
    const relative = source.split('/./')[1];
    const target = relative
      ? join(dest, relative)
      : source.endsWith('/') || !args.at(-1)?.endsWith('/')
        ? dest
        : join(dest, basename(source));
    cpSync(source, target, { recursive: true });
  }
}

function phoneRun(
  phone: Phone,
  opts: { onRsync?: () => void; fail?: (bin: string, cmd: string) => boolean; calls?: string[] } = {},
): DeployRun {
  return async (bin, args): Promise<DeployRunResult> => {
    const cmd = args.at(-1) ?? '';
    opts.calls?.push(bin === 'ssh' ? cmd : bin);
    if (opts.fail?.(bin, cmd)) return { stdout: '', stderr: `${bin} failed here`, code: 1 };
    const ok = (stdout = '') => ({ stdout, stderr: '', code: 0 });
    if (bin === 'git') return ok(args[0] === 'rev-parse' ? 'abc123def456\n' : '');
    if (bin === 'rsync') {
      opts.onRsync?.();
      fakeRsync(phone, args);
      return ok();
    }
    if (cmd.includes('/trpc/settings.modules'))
      return ok(JSON.stringify({ result: { data: [{ name: 'alpha', kind: 'private', status: 'on' }] } }));
    if (cmd.includes('/trpc/health')) return ok('{"result":{"data":{"ok":true}}}');
    if (cmd.includes('tail -n 30')) return ok('last-log-line\n');
    const result = phone.sh(cmd);
    return { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1 };
  };
}

function deployTo(repo: string, moduleRoots: readonly string[], run: DeployRun) {
  return runServerDeploy({
    repo,
    moduleRoots,
    bootTemplate,
    deployConfig: {
      kind: 'termux',
      target: 'hub@192.0.2.10:8022',
      remoteDir: 'hub',
      modules: ['alpha'],
      healthPort: 4180,
    },
    apply: true,
    pollAttempts: 1,
    pollDelayMs: 0,
    sleep: async () => {},
    run,
  });
}

// What a previous deploy and a running Hub leave behind.
function installHub(phone: Phone): void {
  phone.put('hub/apps/server/src/index.ts', 'old version\n');
  phone.put('hub/config.local.json', 'old setting\n');
  phone.put('hub/extra-one/alpha/skills/paths.local.json', 'old paths\n');
  phone.put('hub/extra-one/alpha/node_modules/dep/x.local.js', 'dependency\n');
  phone.put('.local/state/hub/hub-run.sh', 'old supervisor\n');
}

void test('a failing rsync or install leaves the running folder untouched and never stops Hub', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  for (const failing of ['rsync', 'install'] as const) {
    const phone = createPhone(t);
    installHub(phone);
    const before = phone.tree('hub');
    const calls: string[] = [];
    const run = phoneRun(phone, {
      calls,
      fail: (bin, cmd) => (failing === 'rsync' ? bin === 'rsync' : bin === 'ssh' && cmd.includes('pnpm install')),
    });
    await assert.rejects(deployTo(repo, moduleRoots, run), /failed here/);
    assert.deepEqual(phone.tree('hub'), before, `${failing}: hub changed`);
    assert.equal(phone.has('hub.prev'), false, `${failing}: renamed`);
    assert.equal(
      calls.some((call) => call.includes('hub.pid')),
      false,
      `${failing}: the server must not stop`,
    );
  }
});

void test('the swap stops Hub and starts a folder holding the settings saved during the preparation', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  phone.put('hub.next/stale-from-an-older-attempt', 'x\n');
  // Not a child of this process, so it does not linger as a zombie while `spawnSync` blocks.
  const pid = Number(phone.sh('sleep 30 >/dev/null 2>&1 & echo $!').stdout.trim());
  assert.ok(pid > 1);
  t.after(() => phone.sh(`kill ${pid} 2>/dev/null || true`));
  phone.put('.local/state/hub/hub.pid', `${pid}\n`);

  await deployTo(
    repo,
    moduleRoots,
    phoneRun(phone, {
      onRsync: () => {
        phone.put('hub/config.local.json', 'saved meanwhile\n');
        phone.put('hub/extra-one/alpha/skills/paths.local.json', 'paths saved meanwhile\n');
        phone.put('hub/extra-one/alpha/node_modules/dep/x.local.js', 'not a local file\n');
      },
    }),
  );

  assert.match(await phone.waitStarted(), /\/hub\/apps\/server\/src\/index\.ts/);
  assert.notEqual(phone.sh(`kill -0 ${pid}`).status, 0);
  assert.equal(phone.read('.local/state/hub/hub.pid.stop'), `${pid}\n`);
  assert.equal(phone.read('hub/config.local.json'), 'saved meanwhile\n');
  assert.equal(phone.read('hub/extra-one/alpha/skills/paths.local.json'), 'paths saved meanwhile\n');
  assert.equal(phone.read('hub/extra-one/alpha/node_modules/dep/x.local.js'), 'dependency\n');
  assert.equal(phone.read('hub/apps/server/src/index.ts'), 'console.log("hub");\n');
  assert.equal(phone.read('hub.prev/apps/server/src/index.ts'), 'old version\n');
  assert.equal(phone.has('hub.next'), false);
  assert.equal(phone.has('hub/stale-from-an-older-attempt'), false);
  assert.equal(phone.read('.local/state/hub/hub-run.sh.prev'), 'old supervisor\n');
  assert.match(phone.read('.local/state/hub/hub-run.sh'), /HUB_SUPERVISED=1/);
});

void test('the oldest version is removed while Hub still runs, not during the stop', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  phone.put('hub.prev/oldest', 'x\n');
  let presentAtStop: boolean | undefined;
  const run = phoneRun(phone);
  await deployTo(repo, moduleRoots, (bin, args, options) => {
    if (bin === 'ssh' && args.at(-1)?.includes('"$PID_FILE.stop"')) presentAtStop = phone.has('hub.prev');
    return run(bin, args, options);
  });
  assert.equal(presentAtStop, false);
  assert.equal(phone.read('hub.prev/apps/server/src/index.ts'), 'old version\n');
});

void test('a retry after a deploy that failed before the swap keeps the supervisor matching the previous version', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  await assert.rejects(
    deployTo(repo, moduleRoots, phoneRun(phone, { fail: (_, cmd) => cmd.includes('"$PID_FILE.stop"') })),
  );
  assert.equal(phone.read('.local/state/hub/hub-run.sh'), 'old supervisor\n');
  await deployTo(repo, moduleRoots, phoneRun(phone));
  assert.equal(phone.read('.local/state/hub/hub-run.sh.prev'), 'old supervisor\n');
});

void test('the first deploy ever starts from an empty folder', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  await deployTo(repo, moduleRoots, phoneRun(phone));
  await phone.waitStarted();
  assert.equal(phone.read('hub/apps/server/src/index.ts'), 'console.log("hub");\n');
  assert.equal(phone.has('hub.next'), false);
  assert.equal(phone.has('hub.prev'), false);
});

void test('a deploy first puts hub.prev back when a cut swap left no hub', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  renameSync(join(phone.root, 'hub'), join(phone.root, 'hub.prev'));
  await deployTo(repo, moduleRoots, phoneRun(phone));
  assert.equal(phone.read('hub/config.local.json'), 'old setting\n');
  assert.equal(phone.read('hub.prev/apps/server/src/index.ts'), 'old version\n');
});

void test('a phone restart between the two renames: the boot script starts the previous version', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  // The second rename kills the shell, and nothing more reaches the phone.
  phone.stub('mv', 'case "$1" in */hub.next) kill -9 "$PPID"; exit 1 ;; esac\nexec /usr/bin/mv "$@"');
  let cut = false;
  const run = phoneRun(phone, { fail: () => cut });
  await assert.rejects(
    deployTo(repo, moduleRoots, async (bin, args, options) => {
      const result = await run(bin, args, options);
      if (result.code !== 0) cut = true;
      return result;
    }),
  );
  assert.equal(phone.has('hub'), false);
  assert.equal(phone.has('hub.prev'), true);

  const boot = phone.sh(`sh "$HOME/.termux/boot/start.sh"`);
  assert.equal(boot.status, 0, boot.stderr);
  assert.match(await phone.waitStarted(), /\/hub\/apps\/server\/src\/index\.ts/);
  assert.equal(phone.read('hub/apps/server/src/index.ts'), 'old version\n');
});

void test('a swap that fails with Hub stopped starts the version in place again', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  phone.stub('mv', 'case "$1" in */hub.next) exit 1 ;; esac\nexec /usr/bin/mv "$@"');
  await assert.rejects(deployTo(repo, moduleRoots, phoneRun(phone)), /ssh swap/);
  assert.match(await phone.waitStarted(), /\/hub\/apps\/server\/src\/index\.ts/);
  assert.equal(phone.read('hub/apps/server/src/index.ts'), 'old version\n');
});

const NEW_VERSION = 'console.log("hub");\n';
const OLD_VERSION = 'old version\n';
const SERVER_FILE = 'hub/apps/server/src/index.ts';
const isHealth = (cmd: string) => cmd.includes('/trpc/health');

function rollbackOn(run: DeployRun, apply = true) {
  return runServerRollback({
    moduleRoots: [],
    deployConfig: { kind: 'termux', target: 'hub@192.0.2.10:8022', remoteDir: 'hub', healthPort: 4180 },
    apply,
    pollAttempts: 1,
    pollDelayMs: 0,
    sleep: async () => {},
    run,
  });
}

void test('a new version that never answers gives way to the previous one, and the deploy still fails', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  phone.put('hub/build-id', 'oldbuild\n');
  // Copies left by older deploys say nothing about this one.
  phone.put('.local/state/hub/hub.db.pre-migrate-older/snapshot.db', 'x');
  const run = phoneRun(phone, {
    fail: (_, cmd) => {
      if (!isHealth(cmd) || phone.read(SERVER_FILE) === OLD_VERSION) return false;
      phone.put('hub/config.local.json', 'saved by the new version\n');
      return true;
    },
  });
  await assert.rejects(
    deployTo(repo, moduleRoots, run),
    /last-log-line[\s\S]*Went back to the previous version \(oldbuild\)/,
  );
  assert.equal(phone.read(SERVER_FILE), OLD_VERSION);
  assert.equal(phone.read('hub/config.local.json'), 'saved by the new version\n');
  assert.equal(phone.read('hub.prev/apps/server/src/index.ts'), NEW_VERSION);
  assert.equal(phone.has('hub.next'), false);
  assert.equal(phone.read('.local/state/hub/hub-run.sh'), 'old supervisor\n');
  assert.match(phone.read('.local/state/hub/hub-run.sh.prev'), /HUB_SUPERVISED=1/);
});

void test('when both versions stay silent the message does not claim the previous one answers', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  const run = phoneRun(phone, { fail: (_, cmd) => isHealth(cmd) });
  await assert.rejects(deployTo(repo, moduleRoots, run), (error: Error) => {
    assert.match(error.message, /Going back did not finish: Health check failed/);
    assert.doesNotMatch(error.message, /which answers/);
    return true;
  });
  assert.equal(phone.read(SERVER_FILE), OLD_VERSION);
});

void test('a deploy that migrated the core or a module database stays, and names the copy', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  for (const copy of ['hub.db.pre-migrate-abc', 'modules/alpha.db.pre-migrate-abc']) {
    const phone = createPhone(t);
    installHub(phone);
    const run = phoneRun(phone, {
      fail: (_, cmd) => {
        if (isHealth(cmd)) phone.put(`.local/state/hub/${copy}/snapshot.db`, 'x');
        return isHealth(cmd);
      },
    });
    await assert.rejects(deployTo(repo, moduleRoots, run), (error: Error) => {
      assert.ok(error.message.includes(`/${copy}/snapshot.db`), error.message);
      assert.match(error.message, /pnpm server:rollback --apply/);
      return true;
    });
    assert.equal(phone.read(SERVER_FILE), NEW_VERSION);
    assert.equal(phone.read('hub.prev/apps/server/src/index.ts'), OLD_VERSION);
  }
});

void test('an unreadable list of copies is not taken for "no migration": the new version is started again', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  const calls: string[] = [];
  const run = phoneRun(phone, { calls, fail: (_, cmd) => isHealth(cmd) || cmd.startsWith('for f in') });
  await assert.rejects(deployTo(repo, moduleRoots, run), /Going back did not finish: ssh list snapshots/);
  assert.equal(phone.read(SERVER_FILE), NEW_VERSION);
  assert.match(calls.at(-1) ?? '', /setsid sh "\$SUPERVISOR"/);
});

void test('a first deploy that never answers has nothing to go back to and is not stopped', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  const calls: string[] = [];
  const run = phoneRun(phone, { calls, fail: (_, cmd) => isHealth(cmd) });
  await assert.rejects(deployTo(repo, moduleRoots, run), /There is no previous version/);
  assert.equal(
    calls.slice(calls.findIndex(isHealth)).some((call) => call.includes('hub.pid')),
    false,
  );
  assert.equal(phone.read(SERVER_FILE), NEW_VERSION);
});

void test('rollback goes back, and run again goes forward, with the settings of the running version', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  const phone = createPhone(t);
  installHub(phone);
  await deployTo(repo, moduleRoots, phoneRun(phone));
  phone.put('hub/config.local.json', 'saved after the deploy\n');
  phone.put('hub.next/leftover', 'x\n');

  assert.match(await rollbackOn(phoneRun(phone)), /Running version: unknown/);
  assert.equal(phone.read(SERVER_FILE), OLD_VERSION);
  assert.equal(phone.read('hub/config.local.json'), 'saved after the deploy\n');
  assert.equal(phone.read('.local/state/hub/hub-run.sh'), 'old supervisor\n');
  assert.equal(phone.has('hub.next'), false);

  assert.match(await rollbackOn(phoneRun(phone)), /Running version: abc123def456/);
  assert.equal(phone.read(SERVER_FILE), NEW_VERSION);
  assert.match(phone.read('.local/state/hub/hub-run.sh'), /HUB_SUPERVISED=1/);
});

void test('rollback without a previous version changes nothing, and its preview makes no remote call', async (t) => {
  const phone = createPhone(t);
  installHub(phone);
  const before = phone.tree('hub');
  const calls: string[] = [];
  assert.match(await rollbackOn(phoneRun(phone, { calls }), false), /^Preview/);
  assert.deepEqual(calls, []);
  await assert.rejects(rollbackOn(phoneRun(phone, { calls })), /No previous version/);
  assert.equal(calls.length, 1);
  assert.deepEqual(phone.tree('hub'), before);
});

void test('a swap back cut after the first rename starts the previous version', async (t) => {
  const phone = createPhone(t);
  installHub(phone);
  phone.put('hub.prev/apps/server/src/index.ts', 'older version\n');
  // Only the first rename of PREV fails; the recovery's own one works.
  phone.stub(
    'mv',
    'case "$1" in */hub.prev) if [ ! -e "$HOME/cut" ]; then : > "$HOME/cut"; exit 1; fi ;; esac\nexec /usr/bin/mv "$@"',
  );
  await assert.rejects(rollbackOn(phoneRun(phone)), /ssh swap back/);
  assert.match(await phone.waitStarted(), /\/hub\/apps\/server\/src\/index\.ts/);
  assert.equal(phone.read(SERVER_FILE), 'older version\n');
});

void test('after a failed install the next deploy installs again, and the one after that skips', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  writeFileSync(join(moduleRoots[0], 'alpha/package.json'), '{"dependencies":{"linkedom":"^0.18.0"}}\n');
  writeFileSync(join(moduleRoots[0], 'alpha/pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# alpha\n');
  const newer = new Date(Date.now() + 10_000);
  utimesSync(join(repo, 'apps/web/dist/index.html'), newer, newer);

  // A phone in a temp folder: the check and install commands really run there, with a fake pnpm.
  const phone = mkdtempSync(join(tmpdir(), 'hub-deploy-phone-'));
  t.after(() => rmSync(phone, { recursive: true, force: true }));
  mkdirSync(join(phone, 'bin'));
  writeFileSync(
    join(phone, 'bin/pnpm'),
    '#!/bin/sh\necho "$*" >> "$HOME/installs"\n[ ! -e "$HOME/offline" ] || exit 1\n[ "$2" != --dir ] || cd "$3"\nmkdir -p node_modules\n',
    { mode: 0o755 },
  );
  const env = { HOME: phone, PATH: `${join(phone, 'bin')}:${process.env.PATH}` };
  const run: DeployRun = async (bin, args): Promise<DeployRunResult> => {
    const cmd = args.at(-1) ?? '';
    if (bin === 'git' && args[0] === 'rev-parse') return { stdout: 'abc123def456\n', stderr: '', code: 0 };
    if (bin === 'rsync' && cmd.endsWith(':hub.next/'))
      copyFileSync(join(repo, 'pnpm-lock.yaml'), join(phone, 'hub.next/pnpm-lock.yaml'));
    if (bin === 'rsync' && cmd.endsWith('/alpha/'))
      copyFileSync(
        join(moduleRoots[0], 'alpha/pnpm-lock.yaml'),
        join(phone, 'hub.next/extra-one/alpha/pnpm-lock.yaml'),
      );
    if (bin === 'rsync' && cmd.endsWith('/hub-run.sh.next'))
      writeFileSync(join(phone, '.local/state/hub/hub-run.sh.next'), 'supervisor\n');
    if (bin === 'ssh' && cmd.includes('/trpc/settings.modules'))
      return {
        stdout: JSON.stringify({ result: { data: [{ name: 'alpha', kind: 'private', status: 'on' }] } }),
        stderr: '',
        code: 0,
      };
    if (bin === 'ssh' && cmd.includes('/trpc/health'))
      return { stdout: '{"result":{"data":{"ok":true}}}', stderr: '', code: 0 };
    if (bin === 'ssh' && !cmd.includes('hub.pid')) {
      const result = spawnSync('sh', ['-c', cmd], { env, encoding: 'utf8' });
      return { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1 };
    }
    return { stdout: '', stderr: '', code: 0 };
  };
  const deploy = () =>
    runServerDeploy({
      repo,
      moduleRoots,
      bootTemplate,
      deployConfig: {
        kind: 'termux',
        target: 'hub@192.0.2.10:8022',
        remoteDir: 'hub',
        modules: ['alpha'],
        healthPort: 4180,
      },
      apply: true,
      pollAttempts: 1,
      pollDelayMs: 0,
      sleep: async () => {},
      run,
    });
  writeFileSync(join(phone, 'offline'), '');
  await assert.rejects(deploy());
  rmSync(join(phone, 'offline'));

  const second = await deploy();
  assert.match(second, /Install: ran pnpm install/);
  assert.match(second, /Module install \(alpha\): ran pnpm install/);
  const third = await deploy();
  assert.match(third, /Install: skipped pnpm install/);
  assert.match(third, /Module install \(alpha\): skipped pnpm install/);
  const installs = () => readFileSync(join(phone, 'installs'), 'utf8').trim().split('\n').length;
  assert.equal(installs(), 3);

  // An install that fails halfway spoils only the copy being prepared, which is thrown away: the running folder
  // still holds what the old lockfile installed.
  const lock = readFileSync(join(repo, 'pnpm-lock.yaml'), 'utf8');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), `${lock}# changed\n`);
  writeFileSync(join(phone, 'offline'), '');
  await assert.rejects(deploy());
  rmSync(join(phone, 'offline'));
  writeFileSync(join(repo, 'pnpm-lock.yaml'), lock);
  assert.match(await deploy(), /Install: skipped pnpm install/);
  assert.equal(installs(), 4);
});
