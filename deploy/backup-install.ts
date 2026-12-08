import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defaultBackupDir, defaultResticEnvFile, runBackupInstaller } from './backup-installer.ts';
import { desktopDirectories, resolveNode } from './installer.ts';

function parseCliArgs(args: readonly string[], env: NodeJS.ProcessEnv, home: string) {
  let apply = false;
  let uninstall = false;
  let help = false;
  let envFile = defaultResticEnvFile(env, home);
  let backupDir = defaultBackupDir(env, home);

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--help') {
      help = true;
    } else if (arg === '--apply') {
      apply = true;
    } else if (arg === '--uninstall') {
      uninstall = true;
    } else if (arg === '--env-file') {
      const value = args[index + 1];
      if (!value) throw new Error('Missing value for --env-file');
      envFile = value;
      index++;
    } else if (arg === '--backup-dir') {
      const value = args[index + 1];
      if (!value) throw new Error('Missing value for --backup-dir');
      backupDir = value;
      index++;
    } else {
      throw new Error('Unknown option. Use --help.');
    }
  }
  return { apply, uninstall, help, envFile, backupDir };
}

try {
  const parsed = parseCliArgs(process.argv.slice(2), process.env, homedir());
  if (parsed.help) {
    process.stdout.write(
      'Usage: pnpm backup:install [--apply] [--uninstall] [--env-file <path>] [--backup-dir <path>]\n' +
        'Without --apply, only previews the systemd user units and checks the restic env file.\n',
    );
  } else {
    const repo = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
    const templates = {
      service: readFileSync(new URL('./hub-backup.service', import.meta.url), 'utf8'),
      timer: readFileSync(new URL('./hub-backup.timer', import.meta.url), 'utf8'),
    };
    process.stdout.write(
      runBackupInstaller({
        repo,
        node: resolveNode(process.execPath),
        templates,
        ...desktopDirectories(process.env, homedir()),
        envFile: parsed.envFile,
        backupDir: parsed.backupDir,
        apply: parsed.apply,
        uninstall: parsed.uninstall,
      }) + '\n',
    );
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Backup installation failed'}\n`);
  process.exitCode = 1;
}
