# Database: Drizzle v1 + SQLite (`node:sqlite`)

From `apps/server/AGENTS.md`; read it before touching schemas, migrations or module databases.

- One local file, no database server: single user, single writer, small data. Postgres would only earn its place if several machines wrote to the same store.
- Path: `$HUB_DB`, default `~/.local/state/hub/hub.db` (outside the repo). WAL mode and foreign keys are set on open.
- `openDb()` in `src/db/index.ts` applies pending migrations synchronously at startup, before the server listens. Tests use `openDb(':memory:')`. It is `openDatabase(path, migrationsFolder)` with the tracked `drizzle/` folder; the same function opens a module's file (see "Core and module databases"), and closes the handle again when a migration throws.
- `db/index.ts` snapshots existing databases before pending migrations or legacy journal upgrades, before journal-mode/schema writes. Keep its read-only pending check aligned with installed Drizzle journal semantics. Private unique `VACUUM INTO` copies must pass read-only integrity checking; failures abort migration, successful copies survive migration errors/retries. No snapshot for fresh/in-memory/current schemas, no automatic pruning/restore; see `docs/backup.md`. Use explicit primary keys for durable references: VACUUM may renumber implicit rowids.
- Primary keys: `integer` autoincrement for rows that live and die on this machine (sessions, devices, themes). A table whose ids leave it (synced to another store, shown to an agent or a third party, created offline on a device) uses a text UUID from `crypto.randomUUID()` instead, decided when that table is planned.
- Schema in `src/db/schema.ts`, explicit snake_case column names (`integer('started_at', ...)`). Timestamps are `integer` with `mode: 'timestamp_ms'`, booleans `integer` with `mode: 'boolean'`.
- Change the schema, then `pnpm --filter @hub/server db:generate` and commit the folder it writes under `drizzle/`. Never edit a migration that has already run; add a new one. `db:studio` opens Drizzle Studio.
- Drizzle is v1 (release candidate, `drizzle-orm@rc`): the `node-sqlite` driver only exists there. Check the installed typings in `node_modules/drizzle-orm/` before trusting 0.x examples from the web. Relational queries use the v2 object syntax (`where: { id: 1 }`), as in the Efebia projects.
- The core db reaches procedures through the tRPC context (`ctx.db`), never as a module-level singleton.

### Core and module databases

- Public modules declaring `migrations` receive a separate database via `createAppRouter`, at the same `moduleDbPath` as discovered modules; module cleanup runs before database closure.

- Two kinds of file. The **core** database (`hub.db`) belongs to the public modules: devices, layouts, themes, Pomodoro history. A **module** database belongs to one discovered module that declared `migrations` in `defineModule`: `<dirname(dbPath)>/modules/<name>.db`, opened by `discoverModules` through `openDatabase(moduleDbPath(dbPath, name), migrations)`, `:memory:` when the core is. It reaches the module only as `deps.db` in its factory, by closure; `ctx.db` is always the core one, and a module's procedures never read it.
- Isolation is by type and by construction: `discoverModules` takes `DiscoveredDeps` (no `db`), `buildServer` passes it a separate object from the public `ModuleDeps`, and a discovered definition with `coreDb` is refused. `defineModule` types `db` from the options: `migrations` gives it, `coreDb: true` gives the core one, neither gives none (`server-modules-db.test.ts` has a `@ts-expect-error` for that). `pomodoro` and `theme` are the two public modules that declare `coreDb`.
- Failures stay local: the database is opened after the name and zone checks and before `create`; if opening, `create` or the instance check throws, the module's `close` and the database handle are closed and the module is skipped.
- Close order: Fastify runs `onClose` hooks last in, first out, so the database hook is registered before the module's `close` and runs after it (a module can still write in `close`; the same reason the core database hook is registered first in `buildServer`).
- Generating a module's migrations is in `docs/modules.md`; `pnpm --filter @hub/server db:generate` is for the core only.
- drizzle names a foreign key `fk_<table>_<column>_<table>_<column>_fk`, which the private-data guard reads as a token. A new migration with a foreign key gets `-- guard-private: allow generated foreign key name` at the end of that line, before its first run (music `playlist_songs`, 23f). `pnpm check` misses it while the folder is untracked; the guard sees it after `git add`.
