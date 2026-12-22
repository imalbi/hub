import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  parseDeployConfig,
  parseTarget,
  runServerDeploy,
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
        if (cmd.includes('cat "$HOME/hub/node_modules/.hub-installed-lock"')) {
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
      ['rsync', '-az'],
      ['git', 'rev-parse'],
      ['rsync', '-az'],
      ['rsync', '-az'],
      ['rsync', '-az'],
      ['ssh', '-p'],
      ['rsync', '-az'],
      ['ssh', '-p'],
      ['rsync', '-az'],
      ['rsync', '-az'],
      ['ssh', '-p'],
      ['ssh', '-p'],
      ['ssh', '-p'],
      ['ssh', '-p'],
    ],
  );
  assert.deepEqual(changed.calls[0], { bin: 'git', args: ['status', '--porcelain'], cwd: repo });
  assert.deepEqual(changed.calls[2]?.args, [
    '-az',
    '--delete',
    '--exclude=node_modules',
    '-e',
    sshTransport,
    `${join(repo, 'apps/server')}/`,
    'hub@192.0.2.10:hub/apps/server/',
  ]);
  assert.deepEqual(changed.calls[3], {
    bin: 'git',
    args: ['rev-parse', '--short=12', 'HEAD'],
    cwd: repo,
  });
  assert.equal(changed.getBuildIdContent(), 'cafe1234beef\n');
  assert.deepEqual(changed.calls[4]?.args, [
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
    'hub@192.0.2.10:hub/',
  ]);
  assert.match(changed.getBuildIdArg(), /\/\.\/build-id$/);
  assert.deepEqual(changed.calls[5]?.args, [
    '-az',
    '--delete',
    '-e',
    sshTransport,
    `${join(repo, 'apps/web/dist')}/`,
    'hub@192.0.2.10:hub/apps/web/dist/',
  ]);
  assert.deepEqual(changed.calls[6]?.args, [
    '-az',
    '--delete',
    '--exclude=node_modules',
    '-e',
    sshTransport,
    `${join(repo, 'scripts')}/`,
    'hub@192.0.2.10:hub/scripts/',
  ]);
  assert.deepEqual(changed.calls[8]?.args, [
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
    'hub@192.0.2.10:hub/extra-one/alpha/',
  ]);
  assert.match(changed.calls[9]?.args.at(-1) ?? '', /mkdir -p "\$HOME\/\.termux\/boot" "\$HOME\/\.local\/state\/hub"/);
  assert.equal(changed.calls[10]?.args.includes('--chmod=Fu+rwx'), true);
  assert.match(changed.getBootContent(), /setsid/);
  assert.match(changed.getBootContent(), /hub-run\.sh/);
  assert.match(changed.getBootContent(), /exec "\$@"/);
  assert.match(changed.getBootContent(), /\$HOME\/hub\/apps\/server\/src\/index\.ts/);

  assert.equal(changed.calls[11]?.args.includes('--chmod=Fu+rwx'), true);
  assert.equal(changed.calls[11]?.args.at(-1), 'hub@192.0.2.10:.local/state/hub/hub-run.sh');
  assert.match(changed.getSupervisorContent(), /HUB_SUPERVISED=1/);

  const installCmd = changed.calls[12]?.args.at(-1) ?? '';
  assert.match(
    installCmd,
    /pnpm install --prod --frozen-lockfile --ignore-scripts --config\.confirmModulesPurge=false/,
  );

  const restartIdx = 13;
  const restartCmd = changed.calls[restartIdx]?.args.at(-1) ?? '';
  assert.ok(11 < restartIdx);
  assert.match(restartCmd, /hub\.pid/);
  assert.match(restartCmd, /setsid/);
  // The supervisor restarts whatever dies, so it is told which process is meant to stay down before the kill.
  assert.ok(restartCmd.indexOf('"$PID_FILE.stop"') > 0);
  assert.ok(restartCmd.indexOf('"$PID_FILE.stop"') < restartCmd.indexOf('kill "$OLD_PID"'));
  assert.match(changed.getBootContent(), /> "\$PID_FILE\.stop"/);
  assert.match(restartCmd, /hub-run\.sh/);
  assert.match(restartCmd, /exec "\$@"/);
  assert.match(restartCmd, /< \/dev\/null/);
  assert.equal(restartCmd.includes('pkill') || restartCmd.includes('killall'), false);

  const healthCmd = changed.calls[14]?.args.at(-1) ?? '';
  assert.match(healthCmd, /http:\/\/127\.0\.0\.1:4180\/trpc\/health/);
  assert.match(healthCmd, /Authorization: Bearer \$\(cat "\$HOME\/\.local\/state\/hub\/host\.token"/);

  const moduleStatesCmd = changed.calls[15]?.args.at(-1) ?? '';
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
    /pnpm install --dir "\$HOME\/hub\/extra-one\/alpha" --prod --ignore-scripts --frozen-lockfile --ignore-workspace --config\.confirmModulesPurge=false/,
  );
  assert.doesNotMatch(output, /pnpm install --dir "\$HOME\/hub\/extra-two\/beta"/);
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
      if (cmd.includes('cat "$HOME/hub/extra-one/alpha/node_modules/.hub-installed-lock"')) {
        return { stdout: `${alphaLockHash}  pnpm-lock.yaml\n`, stderr: '', code: 0 };
      }
      if (cmd.includes('cat "$HOME/hub/extra-two/gamma/node_modules/.hub-installed-lock"')) {
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd.includes('cat "$HOME/hub/node_modules/.hub-installed-lock"')) {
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
    'rm -f "$HOME/hub/extra-two/gamma/node_modules/.hub-installed-lock" && pnpm install --dir "$HOME/hub/extra-two/gamma" --prod --ignore-scripts --frozen-lockfile --ignore-workspace --config.confirmModulesPurge=false && sha256sum < "$HOME/hub/extra-two/gamma/pnpm-lock.yaml" > "$HOME/hub/extra-two/gamma/node_modules/.hub-installed-lock"',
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
        if (cmd.includes('cat "$HOME/hub/node_modules/.hub-installed-lock"'))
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

void test('a failing rsync or install stops the deploy before the server restarts', async (t) => {
  const { repo, moduleRoots } = createFixtureRepo(t);
  for (const failing of ['rsync', 'install'] as const) {
    const calls: string[] = [];
    const run: DeployRun = async (bin, args): Promise<DeployRunResult> => {
      const cmd = args.at(-1) ?? '';
      calls.push(bin === 'ssh' ? cmd : bin);
      if (bin === 'git' && args[0] === 'rev-parse') return { stdout: 'abc123def456\n', stderr: '', code: 0 };
      if (bin === 'ssh' && cmd.includes('cat "$HOME/hub/node_modules/.hub-installed-lock"'))
        return { stdout: `${'0'.repeat(64)}  pnpm-lock.yaml\n`, stderr: '', code: 0 };
      if (failing === 'rsync' && bin === 'rsync') return { stdout: '', stderr: 'rsync: connection lost', code: 12 };
      if (failing === 'install' && bin === 'ssh' && cmd.includes('pnpm install'))
        return { stdout: '', stderr: 'install failed', code: 1 };
      return { stdout: '', stderr: '', code: 0 };
    };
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
        pollAttempts: 1,
        pollDelayMs: 0,
        sleep: async () => {},
        run,
      }),
    );
    assert.equal(
      calls.some((call) => call.includes('hub.pid')),
      false,
      `${failing}: the server must not restart`,
    );
  }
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
    if (bin === 'rsync' && cmd.endsWith(':hub/'))
      copyFileSync(join(repo, 'pnpm-lock.yaml'), join(phone, 'hub/pnpm-lock.yaml'));
    if (bin === 'rsync' && cmd.endsWith('/alpha/'))
      copyFileSync(join(moduleRoots[0], 'alpha/pnpm-lock.yaml'), join(phone, 'hub/extra-one/alpha/pnpm-lock.yaml'));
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

  // An install that fails halfway spoils node_modules, so going back to the old lockfile installs too.
  const lock = readFileSync(join(repo, 'pnpm-lock.yaml'), 'utf8');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), `${lock}# changed\n`);
  writeFileSync(join(phone, 'offline'), '');
  await assert.rejects(deploy());
  rmSync(join(phone, 'offline'));
  writeFileSync(join(repo, 'pnpm-lock.yaml'), lock);
  assert.match(await deploy(), /Install: ran pnpm install/);
  assert.equal(installs(), 5);
});
