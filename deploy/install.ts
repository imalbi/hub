import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { desktopDeskOrigin, desktopDirectories, desktopHyprland, resolveNode, runInstaller } from './installer.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write(
    'Usage: pnpm desktop:install [--apply] [--uninstall] [--voice-shortcut] [--desk-url=<origin>]\nWithout --apply, only show the planned changes.\nOptional voice shortcut: Super Shift V (requires curl).\n--desk-url opens the /desk of another Hub (a secondary PC uses the primary origin).\n',
  );
} else if (
  args.some((arg) => !['--apply', '--uninstall', '--voice-shortcut'].includes(arg) && !arg.startsWith('--desk-url='))
) {
  process.stderr.write('Unknown option. Use --help.\n');
  process.exitCode = 1;
} else {
  try {
    const repo = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
    const deskUrl = args.find((arg) => arg.startsWith('--desk-url='))?.slice('--desk-url='.length);
    const desk = {
      hyprland: desktopHyprland(
        readFileSync(new URL('./hypr-hub.lua', import.meta.url), 'utf8'),
        args.includes('--voice-shortcut'),
      ),
      toggle: readFileSync(new URL('./caelestia-toggle.json', import.meta.url), 'utf8'),
    };
    const templates = {
      ...(deskUrl ? desktopDeskOrigin(desk, deskUrl) : desk),
      music: readFileSync(new URL('./hub-music.service', import.meta.url), 'utf8'),
      service: readFileSync(new URL('./hub.service', import.meta.url), 'utf8'),
    };
    process.stdout.write(
      runInstaller({
        repo,
        node: resolveNode(process.execPath),
        templates,
        ...desktopDirectories(process.env, homedir()),
        apply: args.includes('--apply'),
        uninstall: args.includes('--uninstall'),
      }) + '\n',
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Desktop installation failed'}\n`);
    process.exitCode = 1;
  }
}
