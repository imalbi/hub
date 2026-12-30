import { llmGate } from './core/llm-gate.ts';
import { readRealLocalEngineMemory } from './core/local-engine-memory.ts';
import { defaultModuleRoots } from './core/discovery.ts';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newToken } from './core/auth.ts';
import { assertCanListen, configFilePath, loadConfig } from './core/config.ts';
import { defaultDbPath, writeHostTokenFile } from './core/host-token.ts';
import { prepareServerBoot } from './core/replica-boot.ts';
import { RESTART_EXIT_CODE } from './core/settings-router.ts';
import { createShutdown } from './core/shutdown.ts';
import { buildServer } from './server.ts';

// XDG state dir: personal data stays out of the repo and survives reinstalls of it.
const dbPath = defaultDbPath();

// Served only when it has been built (`pnpm serve`); in dev the web app comes from Vite.
const dist = fileURLToPath(new URL('../../web/dist', import.meta.url));
const webRoot = existsSync(join(dist, 'index.html')) ? dist : undefined;

const loaded = loadConfig();
// Caelestia's own state file; the theme stays off when it does not exist.
const initialConfig = {
  ...loaded,
  theme: { caelestiaScheme: loaded.theme.caelestiaScheme ?? join(homedir(), '.local/state/caelestia/scheme.json') },
};
const boot = await prepareServerBoot({
  dbPath,
  config: initialConfig,
  backupDir: initialConfig.backup.dir,
});
const config = boot.config;
assertCanListen(config);
const hostToken = newToken();
await writeHostTokenFile(dbPath, hostToken);

// Loopback unless the config opens it, and then only with an origin allowlist and device pairing in place.
const app = buildServer({
  dbPath: boot.dbPath,
  config,
  hostToken,
  webRoot,
  moduleRoots: defaultModuleRoots,
  autoBackup: true,
  fallback: boot.fallback,
  fallbackNotice: boot.fallbackNotice,
  deps: {
    llmGate,
    readLocalEngineMemory: readRealLocalEngineMemory,
    exit: (code) => shutdown(code),
  },
  // Under systemd (`INVOCATION_ID`) or the server supervisor (`HUB_SUPERVISED` from `deploy/phone/hub-run.sh`),
  // a save exits 75 and the supervisor starts it again. From a terminal (`pnpm dev`, `pnpm serve`) it only writes the file.
  settings: {
    configPath: configFilePath(),
    // Closing first runs every module's cleanup: a running Lavoro collection is cancelled and recorded, not killed.
    onRestart: process.env.INVOCATION_ID || process.env.HUB_SUPERVISED ? () => shutdown(RESTART_EXIT_CODE) : undefined,
  },
});
const shutdown = createShutdown(
  () => app.close(),
  (error) => app.log.error(error, 'Shutdown failed'),
);
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());

await app.listen({
  host: config.server.host,
  port: Number(process.env.HUB_PORT ?? 4180),
});

// Loaded now, with the server already answering, so the first question does not wait for it.
if (config.assistant.enabled)
  import('./core/llm-langchain.ts').catch((error: unknown) => app.log.error(error, 'LangChain did not load'));
