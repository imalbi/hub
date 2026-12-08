# Desktop integration

- `install.ts` is the CLI; `installer.ts` holds planning, validation and file operations. No runtime dependencies. Tests use temporary config/state directories and an injected command runner; never call the real installer with `--apply` during agent work.
- No `--apply` means no writes, build, service calls or temporary files, including with `--uninstall`. Unknown options fail. Apply builds the web app before changing configuration, then reloads systemd and enables/starts the user service. After updating a running backend, the owner restarts `hub.service`.
- Targets are `systemd/user/hub.service`, `caelestia/hypr-user.lua` and `caelestia/cli.json` under the XDG config directory. Lua uses `-- >>> hub` / `-- <<< hub`; `hypr-user.conf` is never touched. Caelestia supports arbitrary toggle names and handles spawning, moving and toggling the workspace itself.
- The ownership manifest is `hub/desktop-install.json` under the XDG state directory, mode 0600, outside the repo. It saves original/installed text to restore exact bytes when unchanged; reinstall refreshes the originals with unrelated user additions. During writes, `pending` records the previous snapshot so both old and new owned values remain recoverable after interruption; it is cleared after the writes finish. Do not delete the manifest to bypass a conflict.
- Existing unowned units/toggles, changed owned units/toggles, ambiguous Lua markers, and symlink targets are refused. Every changed existing file, including the manifest and files being removed, gets an adjacent timestamped `.hub-backup-*` copy. Backups are retained after uninstall.
- `resolveNode()` follows symlinks and rejects remaining `/run/` or fnm session paths. The unit runs Node directly, uses systemd path escaping and `ExecStart=:` to disable dollar expansion. Config, static files and migrations resolve from their source paths, so no working directory is needed.
- Chrome's observed class is `chrome-127.0.0.1__desk-Default`, initial title `127.0.0.1_/desk`, loaded title `Hub`. Match the class with a variable profile suffix plus the initial title; re-measure after Chrome changes. Validate Lua with `luac -p`; validate a rendered unit in a temporary file with `systemd-analyze --user --generators=no --man=no verify`.
- Empty or relative XDG config/state overrides are ignored; `desktopDirectories` uses the supplied home fallback. Tests supply fake paths only. A generated service pins the resolved Node version: after removing/upgrading that installation, the owner reruns `pnpm desktop:install --apply`; no automatic service edits or restart.

- `--voice-shortcut` optionally adds Super+Shift+V through `desktopHyprland`; it calls the fixed loopback `voice.start` endpoint with curl and assumes the default port 4180. Keep it opt-in and inside the owned Lua block so uninstall restores it with the existing manifest.

# Server deploy

- `server-deploy.ts` is the CLI (`pnpm server:deploy`); `server-deployer.ts` holds target parsing, config parsing, dist-freshness checks, and deploy execution. No runtime dependencies in `server-deployer.ts`; `server-deploy.ts` passes `defaultModuleRoots` from `apps/server/src/core/discovery.ts` so `deploy/` never hardcodes private module root paths.
- Target settings live under top-level `deploy` in `config.local.json` (`kind`, `target`, `remoteDir`, `modules`, `healthPort`, with `HUB_SERVER=user@host:port` override), never under `server` (`server` already holds `role`, `host`, `deviceTokenTtlDays`, `allowedOrigins`). Target-specific paths sit behind `TARGET_PROFILES` (`kind: 'termux'`).
- Without `--apply`, only `git status --porcelain` runs (no ssh, rsync, or temp files). Apply requires a clean git tree, a fresh `apps/web/dist`, and every UI-bearing module included in `deploy.modules`.
- Remote `pnpm install --prod --frozen-lockfile --ignore-scripts --config.confirmModulesPurge=false` runs only when `pnpm-lock.yaml` sha256 differs. Restart stops only the PID in `$HOME/.local/state/hub/hub.pid` (never a name pattern) and launches Node detached with `setsid`/`nohup` and `< /dev/null` (`deploy/phone/boot-start.sh` uses the same pid-file and detachment pattern).
- On the always-on server, the owner sets `server.trustLoopback: false` in `config.local.json` so loopback requests without a token are never treated as owner.
- To pair clients or nodes on that server over ssh, run `pnpm pairing:code [--scope deck|owner-desk|node]` (reads `host.token` next to the database).

# Server migrate

- `server-migrate.ts` (`pnpm server:migrate`) reuses target/ssh/rsync/restart/health helpers from `server-deployer.ts` plus `createBackup().sources()`, `snapshotDatabaseSources`, and `verifyReplicaDatabases` (`restore-pending.partial` -> `restore-pending`). Preview makes no remote calls unless `--check-secrets` is passed (prints key names and `present`/`missing` status only, never values).
- `--apply` runs `backup.run`, stops local `hub.service`, snapshots via read-only `node:sqlite` (`immutable=1` when no `-wal`/`-shm` sidecars exist so PC state stays untouched), ships to `restore-pending.partial`, saves `last-migrate-manifest.json`, promotes to `restore-pending`, restarts the remote server, polls `/trpc/health` with `host.token`, and runs a read-only remote `verifyReplicaDatabases` check. It never restarts the PC unit or edits any config.
- Failback: set PC `config.local.json` `server.role` back to `standalone` (removing `server.primary`) and run `systemctl --user start hub.service`. The PC state dir is untouched; the server retains the migrated copy and its pre-swap backup under `$HOME/.local/state/hub/backups/`.

# Off-site backup

- `backup-install.ts` (`pnpm backup:install`) and `backup-installer.ts` install `hub-backup.service` + `hub-backup.timer` under `systemd/user/` using `hub/backup-install.json` ownership tracking (same dry-run / `--apply` / `--uninstall --apply` / `.hub-backup-*` pattern as `installer.ts`).
- `hub-backup.env.example` holds placeholders only (`RESTIC_REPOSITORY`, `RESTIC_PASSWORD_FILE`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`). `backup-installer.ts` refuses `--apply` while the target env file (default `restic.env` under XDG config `hub/`) is missing, a symlink, relative for `RESTIC_PASSWORD_FILE`, or still has placeholders.
- `restic-backup.ts` runs `restic backup` on dated `YYYY-MM-DD` folders plus `replicas/primary`, `restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune`, and `restic check --read-data-subset=5%` via argument arrays only. Tests inject fake `fs` and `exec`.
