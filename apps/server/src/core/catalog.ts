import { eq } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';
import { satisfies, valid } from 'semver';
import { z } from 'zod';
import { mkdir, lstat, readFile, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRPCError } from '@trpc/server';
import PQueue from 'p-queue';
import type { Db } from '../db/index.ts';
import { catalogState, installedModules, moduleSources } from '../db/schema.ts';
import {
  copyModuleAtomically,
  deriveSourceId,
  isAllowedGitUrl,
  parseCatalogManifest,
  RESERVED_CORE_NAMES,
  resolveSafeModulePath,
  type CatalogManifest,
  type CatalogModuleEntry,
} from './catalog-manifest.ts';
import { installedRoot, moduleNameSchema, privateRoot, reposRoot } from './discovery.ts';
import { invalidGitUrl } from './errors.ts';
import { envWithNodeBin, type Run } from './exec.ts';
import type { createJobRunner } from './jobs.ts';

export const HARDENED_GIT_FLAGS = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.symlinks=false',
  '-c',
  'submodule.recurse=false',
] as const;

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0' };
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const DEFAULT_BUILD_COMMAND = { bin: 'pnpm', args: ['--dir', repoRoot, '--filter', '@hub/web', 'build'] };

export type CatalogJobSummary = ReturnType<ReturnType<typeof createJobRunner>['list']>[number];

export type CatalogSourceModuleView = {
  name: string;
  title: string;
  description: string;
  version: string;
  path: string;
  minHubVersion?: string;
  provides?: string[];
  requires?: string[];
  optional?: Record<string, string>;
  hubCompatible: boolean;
  missingRequires: string[];
  activeOptional: string[];
  installed: boolean;
  installedFromOtherSource: boolean;
  installedVersion: string | null;
  installedCommit: string | null;
  updateAvailable: boolean;
  localConflict: boolean;
};

export type CatalogSourceView = {
  id: string;
  name: string;
  description: string;
  url: string;
  commitSha: string;
  addedAt: number;
  lastSyncedAt: number;
  syncError: string | null;
  manifestError: string | null;
  modules: CatalogSourceModuleView[];
};

export type CatalogInstalledView = {
  name: string;
  sourceId: string;
  modulePath: string;
  title: string;
  description: string;
  version: string;
  installedCommit: string;
  installedAt: number;
  updatedAt: number;
  localConflict: boolean;
  updateAvailable: boolean;
};

export type CatalogState = {
  sources: CatalogSourceView[];
  installed: CatalogInstalledView[];
  pendingApply: boolean;
  canRestart: boolean;
  buildJob: CatalogJobSummary | null;
};

export type CatalogOptions = {
  db: Db;
  run: Run;
  jobs: ReturnType<typeof createJobRunner>;
  reposDir?: string;
  installedDir?: string;
  localDir?: string;
  reservedNames?: ReadonlySet<string>;
  buildCommand?: { bin: string; args: string[] };
  gitTimeoutMs?: number;
  buildTimeoutMs?: number;
  onRestart?: () => void;
  available?: () => readonly string[];
  /**
   * The PC runs the server deploy after a module change: build, then `command`, then its own restart. Only when
   * every `cleanRepos` working tree is clean, so the deploy (which refuses a dirty tree anyway) never ships half a change.
   */
  deploy?: { command: { bin: string; args: string[] }; cleanRepos: readonly string[]; timeoutMs?: number };
};

export type DeployOutcome = 'none' | 'started' | 'skipped';

const HUB_VERSION = z
  .object({ version: z.string().refine((value) => valid(value) !== null) })
  .parse(JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'))).version;

function isHubCompatible(entry: CatalogModuleEntry) {
  const minimum = entry.minHubVersion;
  return !minimum || satisfies(HUB_VERSION, valid(minimum) ? `>=${minimum}` : minimum);
}

const MAX_MANIFEST_BYTES = 256 * 1024;

async function readManifestFromRepo(repoPath: string, reservedNames: ReadonlySet<string>): Promise<CatalogManifest> {
  const manifestPath = join(repoPath, 'hub-catalog.json');
  let info;
  try {
    info = await lstat(manifestPath);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('Missing hub-catalog.json', { cause: error });
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new Error('hub-catalog.json must be a regular file');
  if (info.size > MAX_MANIFEST_BYTES) throw new Error('hub-catalog.json exceeds size limit');
  const rawText = await readFile(manifestPath, 'utf8');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new Error('Invalid JSON in hub-catalog.json');
  }
  const manifest = parseCatalogManifest(parsedJson, reservedNames);
  for (const mod of manifest.modules) {
    await resolveSafeModulePath(repoPath, mod.path);
  }
  return manifest;
}

function summarizeError(error: unknown, fallback: string) {
  if (error instanceof TRPCError) return error.message;
  // Raw fs/errno errors often carry absolute OS paths in `.message`.
  if (error instanceof Error && 'code' in error) return fallback;
  if (error instanceof Error && error.message.trim()) return error.message.slice(0, 240);
  return fallback;
}

export function createCatalogService({
  db,
  run,
  jobs,
  reposDir = reposRoot,
  installedDir = installedRoot,
  localDir = privateRoot,
  reservedNames = RESERVED_CORE_NAMES,
  buildCommand = DEFAULT_BUILD_COMMAND,
  gitTimeoutMs = 30_000,
  buildTimeoutMs = 600_000,
  onRestart,
  available = () => [],
  deploy,
}: CatalogOptions) {
  const queue = new PQueue({ concurrency: 1 });

  let closed = false;
  const watchers = new Set<AbortController>();

  const git = (args: readonly string[]) =>
    run('git', [...HARDENED_GIT_FLAGS, ...args], { timeoutMs: gitTimeoutMs, env: GIT_ENV });

  async function readHeadSha(repoPath: string, ref = 'HEAD') {
    const rev = await git(['-C', repoPath, 'rev-parse', ref]);
    const sha = rev.stdout.trim();
    if (rev.code !== 0 || !/^[0-9a-f]{7,64}$/i.test(sha)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Could not read repository HEAD commit' });
    }
    return sha;
  }

  async function getPendingApply() {
    const [row] = await db.select().from(catalogState).where(eq(catalogState.id, 1));
    return row?.pendingApply ?? false;
  }

  async function setPendingApply(pendingApply: boolean) {
    const now = new Date();
    await db
      .insert(catalogState)
      .values({ id: 1, pendingApply, updatedAt: now })
      .onConflictDoUpdate({
        target: catalogState.id,
        set: { pendingApply, updatedAt: now },
      });
  }

  function hasLocalConflict(name: string) {
    return existsSync(join(localDir, name));
  }

  async function readManifestSafe(
    repoPath: string,
  ): Promise<{ manifest: CatalogManifest; error: null } | { manifest: null; error: string }> {
    try {
      const manifest = await readManifestFromRepo(repoPath, reservedNames);
      return { manifest, error: null };
    } catch (error) {
      return { manifest: null, error: summarizeError(error, 'Invalid hub-catalog.json manifest') };
    }
  }

  function isBuildRunning() {
    return (
      watchers.size > 0 ||
      jobs.list().some((job) => job.action === 'catalog.build' && (job.status === 'queued' || job.status === 'running'))
    );
  }

  async function state(): Promise<CatalogState> {
    const [sources, installedRows, pendingApply] = await Promise.all([
      db.select().from(moduleSources),
      db.select().from(installedModules),
      getPendingApply(),
    ]);
    const active = new Set(available());
    const installedByName = new Map(installedRows.map((row) => [row.name, row]));
    const sourceById = new Map(sources.map((row) => [row.id, row]));
    const manifestBySource = new Map<string, CatalogManifest>();

    const sourceViews: CatalogSourceView[] = await Promise.all(
      sources
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .map(async (source) => {
          const read = await readManifestSafe(source.localPath);
          if (read.manifest) manifestBySource.set(source.id, read.manifest);
          const modules: CatalogSourceModuleView[] = (read.manifest?.modules ?? []).map((entry) => {
            const existing = installedByName.get(entry.name);
            const fromThisSource = existing?.sourceId === source.id;
            const updateAvailable =
              fromThisSource &&
              existing !== undefined &&
              (existing.version !== entry.version || existing.installedCommit !== source.commitSha);
            return {
              name: entry.name,
              title: entry.title,
              description: entry.description,
              version: entry.version,
              path: entry.path,
              hubCompatible: isHubCompatible(entry),
              provides: entry.provides,
              requires: entry.requires,
              optional: entry.optional,
              missingRequires: (entry.requires ?? []).filter((name) => !active.has(name)),
              activeOptional: Object.keys(entry.optional ?? {}).filter((name) => active.has(name)),
              ...(entry.minHubVersion && { minHubVersion: entry.minHubVersion }),
              installed: fromThisSource,
              installedFromOtherSource: Boolean(existing && existing.sourceId !== source.id),
              installedVersion: existing ? existing.version : null,
              installedCommit: existing ? existing.installedCommit : null,
              updateAvailable,
              localConflict: hasLocalConflict(entry.name),
            };
          });
          return {
            id: source.id,
            name: source.name,
            description: source.description,
            url: source.url,
            commitSha: source.commitSha,
            addedAt: source.addedAt.getTime(),
            lastSyncedAt: source.lastSyncedAt.getTime(),
            syncError: source.syncError ?? null,
            manifestError: read.error,
            modules,
          };
        }),
    );

    const installed: CatalogInstalledView[] = installedRows
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((row) => {
        const source = sourceById.get(row.sourceId);
        const manifest = manifestBySource.get(row.sourceId);
        const entry = manifest?.modules.find((mod) => mod.name === row.name);
        const updateAvailable = Boolean(
          source && entry && (entry.version !== row.version || source.commitSha !== row.installedCommit),
        );
        return {
          name: row.name,
          sourceId: row.sourceId,
          modulePath: row.modulePath,
          title: row.title,
          description: row.description,
          version: row.version,
          installedCommit: row.installedCommit,
          installedAt: row.installedAt.getTime(),
          updatedAt: row.updatedAt.getTime(),
          localConflict: hasLocalConflict(row.name),
          updateAvailable,
        };
      });

    const buildJob = jobs.list().find((job) => job.action === 'catalog.build') ?? null;

    return {
      sources: sourceViews,
      installed,
      pendingApply,
      canRestart: Boolean(onRestart),
      buildJob,
    };
  }

  /**
   * A database that moved to another machine (the deploy never ships the clones) keeps its sources but not their
   * folders: clone them again, or every module of the catalog reads as gone.
   */
  async function restoreClone(source: typeof moduleSources.$inferSelect) {
    if (existsSync(source.localPath)) return source;
    const localPath = join(reposDir, source.id);
    if (!existsSync(localPath)) {
      await mkdir(reposDir, { recursive: true });
      const cloned = await git(['clone', '--depth', '1', '--', source.url, localPath]);
      if (cloned.code !== 0) {
        await rm(localPath, { recursive: true, force: true });
        return source;
      }
    }
    const restored = { localPath, commitSha: await readHeadSha(localPath), syncError: null };
    await db.update(moduleSources).set(restored).where(eq(moduleSources.id, source.id));
    return { ...source, ...restored };
  }

  void queue
    .add(async () => {
      for (const source of await db.select().from(moduleSources)) await restoreClone(source);
    })
    // Offline or shutting down: "Aggiorna catalogo" tries again.
    .catch(() => undefined);

  function addSource({ url }: { url: string }) {
    return queue.add(async () => {
      if (!isAllowedGitUrl(url)) {
        throw invalidGitUrl();
      }
      const existingRows = await db.select().from(moduleSources);
      if (existingRows.some((row) => row.url === url)) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Catalog repository already registered' });
      }
      const id = deriveSourceId(url, new Set(existingRows.map((row) => row.id)));
      await mkdir(reposDir, { recursive: true });
      const localPath = join(reposDir, id);
      await rm(localPath, { recursive: true, force: true });
      try {
        const cloned = await git(['clone', '--depth', '1', '--', url, localPath]);
        if (cloned.code !== 0) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Git clone failed' });
        }
        const commitSha = await readHeadSha(localPath);
        let manifest: CatalogManifest;
        try {
          manifest = await readManifestFromRepo(localPath, reservedNames);
        } catch (error) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: summarizeError(error, 'Invalid hub-catalog.json manifest'),
          });
        }
        const now = new Date();
        await db.insert(moduleSources).values({
          id,
          name: manifest.name,
          description: manifest.description,
          url,
          localPath,
          commitSha,
          addedAt: now,
          lastSyncedAt: now,
          syncError: null,
        });
        return { id, name: manifest.name, commitSha };
      } catch (error) {
        await rm(localPath, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    });
  }

  function syncSource({ id }: { id: string }) {
    return queue.add(async () => {
      const [stored] = await db.select().from(moduleSources).where(eq(moduleSources.id, id));
      if (!stored) throw new TRPCError({ code: 'NOT_FOUND', message: 'Catalog repository not found' });
      const source = await restoreClone(stored);

      /** Keeps the reason for the page, then fails the call. The default is a local clone that cannot be moved safely. */
      async function refuse(message: string, code: TRPCError['code'] = 'CONFLICT'): Promise<never> {
        await db.update(moduleSources).set({ syncError: message }).where(eq(moduleSources.id, id));
        throw new TRPCError({ code, message });
      }

      const repo = source.localPath;
      async function assertClean(expectedHead: string) {
        const status = await git([
          '-C',
          repo,
          'status',
          '--porcelain=v1',
          '--untracked-files=all',
          '--ignored=matching',
        ]);
        if (status.code !== 0) throw new Error('Impossibile controllare il repository. Verifica lo stato con Git.');
        if (status.stdout.length > 0) {
          throw new Error(
            'Il repository contiene file locali. Salva o sposta il lavoro, inclusi i file ignorati, prima di sincronizzare.',
          );
        }
        if ((await readHeadSha(repo)) !== expectedHead) {
          throw new Error('Il repository è cambiato durante la sincronizzazione. Verifica lo stato con Git.');
        }
      }

      let startingHead: string;
      let commitSha: string;
      try {
        startingHead = await readHeadSha(repo);
        await assertClean(startingHead);
      } catch (error) {
        return refuse(summarizeError(error, 'Impossibile controllare il repository.'));
      }

      const fetched = await git(['-C', repo, 'fetch', 'origin']);
      if (fetched.code !== 0) return refuse('Git fetch failed', 'BAD_GATEWAY');

      try {
        commitSha = await readHeadSha(repo, 'FETCH_HEAD');
        let ancestry = await git(['-C', repo, 'merge-base', '--is-ancestor', startingHead, commitSha]);
        if (ancestry.code === 1) {
          const shallow = await git(['-C', repo, 'rev-parse', '--is-shallow-repository']);
          if (shallow.code !== 0 || !['true', 'false'].includes(shallow.stdout.trim())) {
            return refuse('Impossibile verificare la cronologia Git.');
          }
          if (shallow.stdout.trim() === 'true') {
            const history = await git(['-C', repo, 'fetch', '--unshallow', 'origin']);
            if (history.code !== 0) return refuse('Impossibile completare la cronologia Git.', 'BAD_GATEWAY');
            ancestry = await git(['-C', repo, 'merge-base', '--is-ancestor', startingHead, commitSha]);
          }
        }
        if (ancestry.code !== 0) {
          return refuse(
            'Aggiornamento non sicuro: verifica i commit locali e la cronologia con Git prima di sincronizzare.',
          );
        }
        await assertClean(startingHead);
      } catch (error) {
        return refuse(summarizeError(error, 'Impossibile verificare il repository.'));
      }

      const updated = await git([
        '-C',
        repo,
        'merge',
        '--ff-only',
        '--no-autostash',
        '--no-overwrite-ignore',
        commitSha,
      ]);
      if (updated.code !== 0) return refuse('Aggiornamento Git non riuscito. Verifica lo stato del repository.');

      let manifest: CatalogManifest;
      try {
        manifest = await readManifestFromRepo(repo, reservedNames);
        await assertClean(commitSha);
      } catch {
        // A separate Git client is outside Hub's queue; never discard its work to recover.
        try {
          await assertClean(commitSha);
          const restored = await git(['-C', repo, 'reset', '--keep', startingHead]);
          if (restored.code !== 0) throw new Error('Rollback failed');
          await assertClean(startingHead);
        } catch {
          return refuse(
            'Ripristino Git non riuscito. Verifica il repository prima di sincronizzare di nuovo.',
            'INTERNAL_SERVER_ERROR',
          );
        }
        return refuse('Manifest del catalogo non valido. Versione precedente ripristinata.', 'UNPROCESSABLE_CONTENT');
      }

      await db
        .update(moduleSources)
        .set({
          name: manifest.name,
          description: manifest.description,
          commitSha,
          lastSyncedAt: new Date(),
          syncError: null,
        })
        .where(eq(moduleSources.id, id));

      return { ok: true as const, commitSha };
    });
  }

  function removeSource({ id }: { id: string }) {
    return queue.add(async () => {
      const [source] = await db.select().from(moduleSources).where(eq(moduleSources.id, id));
      if (!source) throw new TRPCError({ code: 'NOT_FOUND', message: 'Catalog repository not found' });

      const dependent = await db.select().from(installedModules).where(eq(installedModules.sourceId, id));
      if (dependent.length > 0) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Remove installed modules from this catalog first',
        });
      }

      if (existsSync(source.localPath)) {
        const realBase = await realpath(reposDir).catch(() => reposDir);
        const realRepo = await realpath(source.localPath);
        const rel = relative(realBase, realRepo);
        if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Repository path escapes managed directory' });
        }
        await rm(realRepo, { recursive: true, force: true });
      }

      await db.delete(moduleSources).where(eq(moduleSources.id, id));
      return { removed: true as const };
    });
  }

  function assertRequirements(entry: CatalogModuleEntry) {
    if (!isHubCompatible(entry))
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Module requires a different Hub version' });
    const present = new Set(available());
    if (entry.requires?.some((dependency) => !present.has(dependency)))
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Install or enable the required modules first' });
  }

  async function installPackages(staging: string) {
    if (!existsSync(join(staging, 'package.json'))) return;
    // Staging is inside Hub, so pnpm must ignore the ancestor workspace to install only this module.
    const result = await run(
      'pnpm',
      ['install', '--dir', staging, '--ignore-scripts', '--frozen-lockfile', '--ignore-workspace'],
      {
        timeoutMs: 120_000,
        env: { PATH: envWithNodeBin().PATH ?? '' },
      },
    );
    // Package managers may echo authenticated URLs or local paths; never expose their output.
    if (result.code !== 0)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Module dependency installation failed' });
  }

  function assertCanModify(name: string) {
    if (isBuildRunning()) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Cannot modify modules while a catalog build is running' });
    }
    const parsedName = moduleNameSchema.safeParse(name);
    if (!parsedName.success) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid module name' });
  }

  /** Reads the module's entry in its catalog and replaces the installed folder with that version. */
  async function copyFromCatalog(source: typeof moduleSources.$inferSelect, name: string, missing: string) {
    let manifest: CatalogManifest;
    try {
      manifest = await readManifestFromRepo(source.localPath, reservedNames);
    } catch (error) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: summarizeError(error, 'Invalid hub-catalog.json manifest'),
      });
    }

    const entry = manifest.modules.find((mod) => mod.name === name);
    if (!entry) throw new TRPCError({ code: 'NOT_FOUND', message: missing });

    let resolvedSourceDir: string;
    try {
      resolvedSourceDir = await resolveSafeModulePath(source.localPath, entry.path);
    } catch (error) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: summarizeError(error, 'Invalid module path') });
    }

    assertRequirements(entry);
    await copyModuleAtomically(resolvedSourceDir, installedDir, name, installPackages);
    return entry;
  }

  function installModule({ sourceId, name }: { sourceId: string; name: string }) {
    return queue.add(async () => {
      assertCanModify(name);
      if (reservedNames.has(name)) throw new TRPCError({ code: 'CONFLICT', message: 'Module name is reserved' });
      if (hasLocalConflict(name)) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Module is overridden by a local module' });
      }

      const [existing] = await db.select().from(installedModules).where(eq(installedModules.name, name));
      if (existing) throw new TRPCError({ code: 'CONFLICT', message: 'Module is already installed' });

      const [source] = await db.select().from(moduleSources).where(eq(moduleSources.id, sourceId));
      if (!source) throw new TRPCError({ code: 'NOT_FOUND', message: 'Catalog repository not found' });

      const entry = await copyFromCatalog(source, name, 'Module not found in catalog');
      const now = new Date();
      await db.insert(installedModules).values({
        name,
        sourceId: source.id,
        modulePath: entry.path,
        title: entry.title,
        description: entry.description,
        version: entry.version,
        installedCommit: source.commitSha,
        installedAt: now,
        updatedAt: now,
      });
      await setPendingApply(true);

      return {
        name,
        version: entry.version,
        commitSha: source.commitSha,
        pendingApply: true as const,
        deploy: await deployAfterChange(),
      };
    });
  }

  function updateModule({ name }: { name: string }) {
    return queue.add(async () => {
      assertCanModify(name);

      const [installed] = await db.select().from(installedModules).where(eq(installedModules.name, name));
      if (!installed) throw new TRPCError({ code: 'NOT_FOUND', message: 'Module is not installed' });
      if (hasLocalConflict(name)) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Module is overridden by a local module' });
      }

      const [source] = await db.select().from(moduleSources).where(eq(moduleSources.id, installed.sourceId));
      if (!source) throw new TRPCError({ code: 'NOT_FOUND', message: 'Catalog repository not found' });

      const entry = await copyFromCatalog(source, name, 'Module no longer exists in catalog');
      await db
        .update(installedModules)
        .set({
          modulePath: entry.path,
          title: entry.title,
          description: entry.description,
          version: entry.version,
          installedCommit: source.commitSha,
          updatedAt: new Date(),
        })
        .where(eq(installedModules.name, name));
      await setPendingApply(true);

      return {
        name,
        version: entry.version,
        commitSha: source.commitSha,
        pendingApply: true as const,
        deploy: await deployAfterChange(),
      };
    });
  }

  function removeModule({ name }: { name: string }) {
    return queue.add(async () => {
      assertCanModify(name);

      const [installed] = await db.select().from(installedModules).where(eq(installedModules.name, name));
      if (!installed) throw new TRPCError({ code: 'NOT_FOUND', message: 'Module is not installed' });

      // Remove only the module source folder; its SQLite file under `<dbDir>/modules/<name>.db` stays intact.
      await rm(join(installedDir, name), { recursive: true, force: true });
      await db.delete(installedModules).where(eq(installedModules.name, name));
      await setPendingApply(true);

      return { name, removed: true as const, pendingApply: true as const, deploy: await deployAfterChange() };
    });
  }

  async function treeIsClean(repo: string) {
    if (!existsSync(repo)) return true;
    const status = await git(['-C', repo, 'status', '--porcelain']);
    return status.code === 0 && status.stdout.trim() === '';
  }

  /** After a module change on a PC joined to a server: build, deploy it, then restart (see `CatalogOptions.deploy`). */
  async function deployAfterChange(): Promise<DeployOutcome> {
    if (!deploy) return 'none';
    for (const repo of deploy.cleanRepos) {
      if (await treeIsClean(repo)) continue;
      const skipped = jobs.track('catalog.deploy');
      skipped.log('Da portare sul servrino con un deploy');
      // Jobs have no "skipped" status: it ends cancelled, with its reason in the output.
      skipped.finish('cancelled');
      return 'skipped';
    }
    const buildId = jobs.start('catalog.build', buildCommand.bin, buildCommand.args, buildTimeoutMs);
    // The notice stays until the deploy ends well: a failed one leaves the change to apply.
    watchJob(buildId, () => {
      if (closed) return;
      const deployId = jobs.start(
        'catalog.deploy',
        deploy.command.bin,
        deploy.command.args,
        deploy.timeoutMs ?? 900_000,
      );
      restartAfter(deployId);
    });
    return 'started';
  }

  function watchJob(jobId: string, onSuccess: () => void | Promise<void>) {
    const controller = new AbortController();
    watchers.add(controller);
    void (async () => {
      try {
        for await (const list of jobs.updates(controller.signal)) {
          if (closed) break;
          const job = list.find((item) => item.id === jobId);
          if (!job) break;
          if (job.status === 'queued' || job.status === 'running') continue;
          if (job.status === 'completed' && job.exitCode === 0) await onSuccess();
          break;
        }
      } catch {
        // Aborted on server close or stream end.
      } finally {
        watchers.delete(controller);
      }
    })();
  }

  /** The last job of a change: once it ends well there is nothing left to apply. */
  function restartAfter(jobId: string) {
    watchJob(jobId, async () => {
      await setPendingApply(false);
      if (!closed) onRestart?.();
    });
  }

  function apply() {
    return queue.add(async () => {
      if (isBuildRunning()) {
        throw new TRPCError({ code: 'CONFLICT', message: 'A catalog build is already running' });
      }
      const jobId = jobs.start('catalog.build', buildCommand.bin, buildCommand.args, buildTimeoutMs);
      restartAfter(jobId);
      return { jobId, restarting: Boolean(onRestart) };
    });
  }

  function close() {
    closed = true;
    for (const controller of watchers) controller.abort();
    watchers.clear();
  }

  return {
    state,
    addSource,
    syncSource,
    removeSource,
    installModule,
    updateModule,
    removeModule,
    apply,
    close,
  };
}

export type CatalogService = ReturnType<typeof createCatalogService>;
