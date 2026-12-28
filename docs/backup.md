# Backup

Hub copies its own databases once per local day. The service is `apps/server/src/core/backup.ts`.

## What is copied

The core database (`hub.db`) and every module database that is open: public modules with `migrations` and discovered private ones. Each file is copied with `backup()` of `node:sqlite`, which is consistent on a live WAL database. Before publication, every expected file must be regular, nonempty and pass `PRAGMA integrity_check` through a read-only handle; validation handles always close. The expected set is the supplied core handle plus the module handles registered at copy start. A module named `hub` stays separate from the core file. The config file is not copied: it holds secrets, and a settings save already keeps its own `.bak`.

## Where

`<folder>/<YYYY-MM-DD>/hub.db` and `<folder>/<YYYY-MM-DD>/modules/<name>.db`. `<folder>` is `backup.dir` from the config; without it, `backups` next to the core database (`~/.local/state/hub/backups`). The folder is created with mode `0700`.

The default folder sits on the same disk as the data. It protects from a bad migration or a wrong delete, not from a dead disk: point `backup.dir` at another disk or a synced folder.

## When and how many

The server checks at start and then every hour. It skips today's copy only when it verifies against the currently registered database set. An empty, corrupt or incomplete directory does not suppress the daily copy. Enabling another module database requires a new copy; an older copy missing that module is incomplete for current coverage, not evidence that its original operation failed. Legacy copies need no manifest or migration and use the same verification.

A copy goes to `<date>.partial`. After verifying all expected files, a same-day replacement renames the dated directory to `<date>.previous`, publishes the partial directory, and verifies the published files before removing the previous directory. Publication failure restores the previous directory where possible. Failed rollback retains the recovery candidates and reports failure. State reads, eligibility checks and copies are serialized; simultaneous requests share an active copy/check. The service waits for pending work before source database handles close.

After an interruption, the next state read or copy recovers `<date>.previous` first: prefer a verified published directory when both are valid; otherwise restore a verified previous directory. If neither covers the current set, retain both and report failure for manual inspection. Never remove recovery candidates by hand until their contents have been checked. An abandoned safe partial directory can be replaced on the next copy. Unsafe roots, ancestor links, symlinks inside copies and non-directory dated entries are refused; no recursive size accounting traverses a link. Correct the unsafe structure before retrying. Real filesystem errors are failures; only a missing backup root is an empty initial state.

Retention follows a fixed grandfather-father-son schedule: Hub keeps the newest dated copy of each of the last 7 days that have one, plus the newest copy of each of the last 4 ISO weeks (a week's newest copy counts for that week even if it is already kept as a daily). Fixed retention chosen by the owner on 2026-12-08 to keep the local footprint around 300 MB. Older dated folders are removed only after verified publication, and today's copy is never pruned. The `copies` state field counts retained dated directories; it does not certify every historical copy. Only the newest dated directory is checked for `ok`; there is no periodic all-history scrub. Other names are ignored except the service-owned `.partial` and `.previous` recovery directories.

Settings: Impostazioni > Sistema e agenti > Backup (`enabled`, `dir`; retention is fixed). With an in-memory core database (tests, the e2e fake) the service does nothing.

## Before migrations

Before migrating an existing nonempty core or module database, `openDatabase` checks the installed migration names against its journal. Pending migrations, a missing journal or a legacy journal needing an upgrade require a snapshot before schema or journal-mode writes. New, empty, in-memory and current-schema databases need no copy. This protection also runs when daily backups are disabled.

The snapshot is `<database path>.pre-migrate-<unique suffix>/snapshot.db`, next to that database. Each directory is private (`0700`), each snapshot file is `0600`. Synchronous SQLite `VACUUM INTO` includes committed WAL contents; a read-only `PRAGMA integrity_check` must pass before migrations start. Copy or verification failure stops opening that database; a module stays unavailable and a core failure prevents startup. The original data is left unmigrated. Failed incomplete copies are removed when possible; a valid snapshot survives a migration failure, and a retry creates a separate copy without replacing it.

These are standalone SQLite recovery copies, separate from daily retention and the Backup settings row. They are retained until the owner checks and removes them manually, so allow disk space for a full copy per upgrade or failed retry. Startup waits synchronously for copying and verification. They protect each database separately, on the same disk; they do not provide cross-database atomicity or a power-loss guarantee. `VACUUM INTO` preserves explicit primary keys and logical data, but may renumber implicit SQLite rowids; never use an implicit rowid as a durable record reference.

To restore a snapshot, stop Hub first and follow the file-preservation and WAL-removal steps below for that specific database, using its `snapshot.db` as the source. Keep the matching older code/migration set when recovering from a bad upgrade, otherwise restarting applies the pending migration again. No restore or cleanup runs automatically.

## Run it now

The Sistema page has a "Backup" row with an "Esegui" button, and the palette has "Esegui backup" (`backup.run`; the PC or an agent, not a paired device). A failure shows as "Ultima copia non riuscita": no path or driver message is stored or logged. A failed run stays visible, and the next hourly check can retry without a busy loop. A missed day raises no alarm. Verification checks SQLite integrity and expected file coverage, not the meaning of every record, a transaction across databases, or immunity to power loss. Filesystem checks assume another local process does not replace backup paths during an operation.

## Restore by hand

Restore is rare and destructive, so there is no action for it.

1. Select a verified dated copy covering the databases to restore, then stop the service (`systemctl --user stop hub`).
2. Keep the current files aside (`~/.local/state/hub/hub.db`, `-wal`, `-shm`, and `modules/`).
3. Copy the dated `hub.db` and `modules/*.db` over the live ones, and delete the old `-wal` and `-shm` files next to them.
4. Start the service.

## Server replica on the PC

When `server.role === 'primary'`, the primary exposes two read-only HTTP endpoints over the node link: `GET /node/backup/manifest` and `GET /node/backup/latest`. Both authenticate with the paired node token only (the same check used by `/node/ws`, refusing any other credential or disallowed Origin with `403`). The manifest hashes a cached verified `node:sqlite` `backup()` snapshot of `hub.db` and open `modules/*.db` files, rebuilding only when a cheap database change signal moves (`PRAGMA data_version`, `PRAGMA schema_version`, `SELECT total_changes()`, or `.db`/`-wal` file size and `mtimeNs`). `latest` streams a gzipped length-prefixed snapshot archive (`HUBREP1\0`), never live DB files, `config.local.json`, or token files.

When `server.role === 'secondary'` with a configured primary, the PC checks the primary manifest every 60 minutes while the node link is up (unref'd timer) and whenever `backup.run` runs. If every SHA-256 hash matches the latest local replica, nothing is written; otherwise the secondary downloads the archive into `<backup dir>/replicas/primary/<timestamp>.partial`, verifies every entry's SHA-256 and `PRAGMA integrity_check` via a read-only handle, atomically renames the folder, and prunes older replicas to keep only the newest 3. Failed verification deletes the partial folder and keeps previous replicas untouched. On a secondary, the Sistema page's Backup row shows `"Copia del server: <relative time>"` (or `"Copia del server: mai"`).

## Automatic fallback and failback

When a secondary's link to the primary stays disconnected for `server.fallbackAfterMs` (default `60_000` ms, manual config) and at least one verified replica exists in `replicas/primary/`, the secondary writes `fallback.json` beside `hub.db` and exits with code `75` (`RESTART_EXIT_CODE`) so systemd restarts it cleanly. With no verified replica, it stays `secondary`.

At startup (`apps/server/src/index.ts` via `prepareServerBoot` before opening SQLite handles), seeing `fallback.json` copies that replica into `fallback/` beside `hub.db` (if not already present) and boots the process in `standalone` mode (`server.primary` unset) against `fallback/`. `/desk` displays `"Server non raggiungibile: lavori sulla copia del <ora>"` while the PC keeps serving local requests.

While in fallback, the PC polls `GET /node/backup/manifest` on its configured primary every 10 s with its node token:

1. **Primary unchanged:** if the remote manifest matches the manifest saved in `fallback.json`, the PC snapshots its fallback databases and pushes `POST /node/backup/restore` (`application/octet-stream`, 512 MiB cap, node token only) with `x-hub-merge-base` set to the manifest digest. The primary verifies SHA-256 and `PRAGMA integrity_check` into `restore-pending/`, checks that its data still matches `x-hub-merge-base`, and exits `75`. At boot before opening any DB, `applyPendingRestore` backs up the current live `hub.db` and `modules/*.db` into `<backup dir>/<YYYY-MM-DD>` (or `<YYYY-MM-DD>-pre-restore` if today's dated backup already exists) with `.backup-done` crash recovery, atomically swaps the staged files in, and clears `restore-pending/`. Meanwhile, the PC deletes `fallback.json` and `fallback/` and exits `75` to return as `secondary`.
2. **Primary changed (merge):** if the kept replica matches `fallback.manifest`, the PC downloads `GET /node/backup/latest`, compares `base`, PC fallback and server databases row by row in SQL (`core/replica-merge.ts`, no changeset API), and merges PC changes onto the downloaded server copy. Tables without a primary key merge by whole-row count. Explicit rules handle service data (`coreMergeRules` for `hub.db`, module `mergeRules` for `modules/<name>.db`); every unlisted table is owner data. Foreign keys stay off while writing, followed by `PRAGMA foreign_key_check` and `PRAGMA integrity_check`. With zero clashes, the PC parks its copy in `<backup dir>/<YYYY-MM-DD>-fallback` (no notice), pushes the merged archive with `x-hub-merge-base` (removing the parked copy if the push fails), deletes `fallback.json`, and exits `75`. If the server wrote between download and accept, the primary answers `409` and the PC tries again on the next 10 s check.
3. **Real clash or damaged/missing replica:** any schema or database-set mismatch, owner-data clash, constraint failure, or integrity/foreign-key failure refuses all databases so nothing is pushed. The PC parks its copy in `<backup dir>/<YYYY-MM-DD>-fallback`, writes `fallback-notice.json`, deletes `fallback.json`, and exits `75` to return as `secondary`. When the notice exists on startup, `/desk` shows a one-time dismissible bar (`"Il server era cambiato: le modifiche fatte durante l'interruzione sono nella copia del <data>"`, cleared by `nodes.dismissFallbackNotice`).

Known limit: a scheduled mail check or collection that the server ran after its last hourly copy, and the PC ran again during takeover, can still clash and fall back to manual recovery.

## Off-site backup (R2 + restic)

The PC pushes both its dated backup folders and `replicas/primary/` off-site nightly via restic (`deploy/restic-backup.ts`), `deploy/hub-backup.service`, and `deploy/hub-backup.timer` (`Persistent=true`, `RandomizedDelaySec=30m`). Retention is `restic forget --group-by host --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune`, followed by `restic check --read-data-subset=5%`. A run that passes all three writes `offsite.json` (only its time) in the backup folder; the PC sends it to the server with its next manifest request (`x-hub-offsite-at`, so within the hour), and Sistema's Backup row shows it as `Copia fuori casa` (`mai` until the first one).

The restic keys live in the desktop keyring (service `hub-backup`), read with `secret-tool` (libsecret), so no file holds them. restic gets the password through `RESTIC_PASSWORD_COMMAND`. The run needs an unlocked keyring: a timer that fires before login fails with the missing entry names and runs again the next day.

One-time setup by the owner:

1. Create a Cloudflare R2 bucket named `hub-backup` and an R2 API token with object read/write access to it.
2. Store the four entries. Each command asks for the value at a prompt, so it stays out of the shell history. `endpoint` is the account's S3 endpoint, `https://<account-id>.r2.cloudflarestorage.com`, without the bucket. Keep a copy of the restic password outside the PC (password manager or paper): without it the snapshots cannot be read.

```bash
secret-tool store --label='Hub backup access key id' service hub-backup key access-key-id
secret-tool store --label='Hub backup secret access key' service hub-backup key secret-access-key
secret-tool store --label='Hub backup endpoint' service hub-backup key endpoint
secret-tool store --label='Hub backup restic password' service hub-backup key restic-password
```

3. Initialize the repository once, from the repo root:

```bash
node -e "import('./deploy/restic-backup.ts').then((m) => require('node:child_process').execFileSync('restic', ['init'], { stdio: 'inherit', env: m.resticProcessEnv(m.resticEnvFromKeyring()) }))"
```

4. Preview the systemd user units with `pnpm backup:install`, then enable the timer with `pnpm backup:install --apply`. The preview shows `Keyring check: ok` or the missing entry names, and `--apply` refuses to enable `hub-backup.timer` while an entry is missing. Remove the units with `pnpm backup:install --uninstall --apply`.

To restore on a new PC: install `restic` and `secret-tool`, store the same four entries again, and run `pnpm backup:drill --restic --require-non-empty`.

## Restore drill

`scripts/restore-drill.ts` verifies that a copy actually restores and boots without touching live data:

1. Copy a dated backup or replica folder into a temporary directory, or pass `--restic` (keys from the keyring) to run `restic restore latest --target <tmp>` first.
2. Run `PRAGMA integrity_check` on `hub.db` and every `modules/*.db`.
3. Boot an isolated `standalone` server on a free loopback port (`HUB_DB`, empty `HUB_CONFIG`, `HUB_PORT`), verify `/trpc/health` answers `ok: true` with `role: 'standalone'`, stop it by PID, check `notes`, `calendar_events`, and `devices` row counts, and delete the temporary directory.

```bash
pnpm backup:drill ~/.local/state/hub/backups/2026-12-08
pnpm backup:drill ~/.local/state/hub/backups/2026-12-08 --require-non-empty
pnpm backup:drill --restic --require-non-empty
```

Periodic owner chore (quarterly): run `pnpm backup:drill --restic --require-non-empty` to verify the off-site snapshot restores cleanly and boots.
