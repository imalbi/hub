import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

function defaultConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
}

// The change of hands puts hyprlock's config in place: the same sign Latent reads to choose its lock. Read it at each
// use, so nothing needs a restart or an edit that day.
export const caelestiaReplaced = (configDir = defaultConfigDir()) => existsSync(join(configDir, 'hypr/hyprlock.conf'));
