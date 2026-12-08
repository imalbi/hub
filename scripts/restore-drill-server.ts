// Isolated server for the restore drill: real core and migrations on the restored database, but no
// installed modules, no Caelestia theme, no web build and no automatic backup, so nothing on the desktop is touched.
import { loadConfig } from '../apps/server/src/core/config.ts';
import { buildServer } from '../apps/server/src/server.ts';

const dbPath = process.env.HUB_DB;
if (!dbPath) throw new Error('HUB_DB is required');

const loaded = loadConfig();
const app = buildServer({
  dbPath,
  config: { ...loaded, theme: { ...loaded.theme, caelestiaScheme: undefined } },
  moduleRoots: [],
  autoBackup: false,
});
await app.listen({ host: '127.0.0.1', port: Number(process.env.HUB_PORT) });
