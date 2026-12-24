import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defaultModuleRoots } from '../apps/server/src/core/discovery.ts';
import { parseDeployConfig, resolveConfigFile, runServerRollback } from './server-deployer.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write(
    'Usage: pnpm server:rollback [--apply]\nPuts the version before the last deploy back; run again to go forward.\nWithout --apply, only previews the steps. Databases are never restored.\nOverride target with HUB_SERVER=user@host:port.\n',
  );
} else if (args.some((arg) => arg !== '--apply')) {
  process.stderr.write('Unknown option. Use --help.\n');
  process.exitCode = 1;
} else {
  try {
    const repo = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
    const configPath = resolveConfigFile(repo, process.env, homedir());
    const rawConfig: unknown = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
    const output = await runServerRollback({
      moduleRoots: defaultModuleRoots,
      deployConfig: parseDeployConfig(rawConfig),
      envTarget: process.env.HUB_SERVER,
      apply: args.includes('--apply'),
    });
    process.stdout.write(`${output}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Server rollback failed'}\n`);
    process.exitCode = 1;
  }
}
