import { randomUUID } from 'node:crypto';
import { chmod, copyFile, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { TRPCError } from '@trpc/server';
import PQueue from 'p-queue';
import { z } from 'zod';
import { configSchema, type Config } from './config.ts';
import { coreAssistantFormSchema, coreConfigSchema } from './config-schema.ts';
import type { ModuleInfo, ModuleStates } from './module-states.ts';
import {
  formSchema,
  getAt,
  hasManualChanges,
  isObject,
  redactSchema,
  restoreSchemaSecrets,
  secretPaths,
  setAt,
} from './settings-config.ts';
import { assertOpenToAgents } from './agent-privacy.ts';
import { agentOrLoopbackProcedure, protectedProcedure, router } from './trpc.ts';

/** Exit code that asks the service manager for a new start (`Restart=on-failure` restarts on any non-zero code). */
export const RESTART_EXIT_CODE = 75;

const editableCoreSchema = coreConfigSchema.pick({
  mcp: true,
  jobs: true,
  backup: true,
  assistant: true,
  brief: true,
});

// Model and cloud entries live on the IA module page; Sistema e agenti keeps only the assistant switch.
const corePageSchema = editableCoreSchema.extend({
  assistant: coreAssistantFormSchema,
});

/** Only submitted keys replace stored ones, also inside nested objects (a kept secret is simply not sent). */
function mergeSubmitted(stored: unknown, values: Record<string, unknown>, submitted: Record<string, unknown>) {
  const merged: Record<string, unknown> = isObject(stored) ? { ...stored } : {};
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(submitted, key)) continue;
    const sent = submitted[key];
    merged[key] = isObject(value) && isObject(sent) ? mergeSubmitted(merged[key], value, sent) : value;
  }
  return merged;
}

/** A note that throws is no note: the list must still draw. */
function noteOf(setupNote: ModuleInfo['setupNote'], config: unknown) {
  try {
    return setupNote?.(config);
  } catch {
    return undefined;
  }
}

const notFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'No such module' });

async function readFileText(path: string) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The config file as plain JSON; a missing file is an empty config, an unreadable one is refused. */
async function readConfigJson(path: string): Promise<Record<string, unknown>> {
  const text = await readFileText(path);
  if (text === undefined) return {};
  try {
    const json: unknown = JSON.parse(text);
    if (isObject(json)) return json;
  } catch {
    // Falls through to the same refusal.
  }
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'The config file is not valid JSON' });
}

/** Copy the current file to `<path>.bak`, write a temporary file next to it and rename it over the original. */
async function writeConfigSafely(path: string, text: string) {
  const current = await stat(path).catch(() => undefined);
  if (current) await copyFile(path, `${path}.bak`);
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  // Secrets live in this file: keep its permissions, or owner-only for a new one.
  await writeFile(temporary, text, { mode: current?.mode ?? 0o600, flush: true });
  if (current) await chmod(temporary, current.mode);
  await rename(temporary, path);
}

const issueList = (error: z.ZodError, info: ModuleInfo) =>
  error.issues.map(({ path, message }) => {
    const full = path.map(String);
    // Relative to the module's own slice, which is what the form shows.
    const inside = info.configPath.every((key, index) => full[index] === key);
    return { path: inside ? full.slice(info.configPath.length) : full, message };
  });

/**
 * Impostazioni. The PC and agents only, reads included: the deck could otherwise read personal values (site URLs, mail accounts,
 * the job profile) over the LAN. A save validates against the full config schema before touching the file.
 */
export function createSettingsRouter({
  states,
  configPath,
  onCoreSaved,
}: {
  states: ModuleStates;
  configPath?: string;
  onCoreSaved?: (config: Config) => void;
}) {
  const requirePath = () => {
    if (!configPath) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'No config file is set up' });
    return configPath;
  };
  // Saves are read-modify-write on one file: run them one after the other so none overwrites another's change.
  const queue = new PQueue({ concurrency: 1 });
  const known = (name: string) => {
    const info = states.get(name);
    if (!info) throw notFound();
    return info;
  };

  return router({
    core: agentOrLoopbackProcedure
      .meta({ label: 'Leggi sistema', description: 'Read non-sensitive core settings and their schema' })
      .query(async () => {
        const file = await readConfigJson(requirePath());
        return {
          schema: formSchema(corePageSchema),
          value: redactSchema(corePageSchema, corePageSchema.parse(file)),
        };
      }),
    saveCore: agentOrLoopbackProcedure
      .meta({ label: 'Salva sistema', description: 'Save core settings and restart Hub' })
      .input(editableCoreSchema)
      .use(async ({ getRawInput, next }) => next({ ctx: { corePatch: await getRawInput() } }))
      .mutation(({ ctx, input }) =>
        queue.add(async () => {
          const path = requirePath();
          const file = await readConfigJson(path);
          const next = { ...file };
          // Zod defaults also fill omitted children: only submitted fields may replace stored values.
          for (const [section, values] of Object.entries(input)) {
            const submitted = getAt(ctx.corePatch, [section]);
            if (!isObject(submitted)) continue;
            next[section] = mergeSubmitted(file[section], values, submitted);
          }
          if (
            (ctx.client.kind === 'agent' || ctx.agentRequest) &&
            hasManualChanges(editableCoreSchema, editableCoreSchema.parse(file), editableCoreSchema.parse(next))
          )
            throw new TRPCError({ code: 'FORBIDDEN', message: 'These settings require a manual change' });
          const parsed = configSchema.safeParse(next);
          if (!parsed.success)
            return {
              ok: false as const,
              issues: parsed.error.issues.map(({ path, message }) => ({ path: path.map(String), message })),
            };
          // A mistyped name would leave the module open while the page says closed. One closed earlier may be gone since.
          const before = editableCoreSchema.parse(file).mcp.closedModules;
          const names = states.list().map(({ name }) => name);
          const unknown = parsed.data.mcp.closedModules.filter(
            (name) => !before.includes(name) && !names.includes(name),
          );
          if (unknown.length > 0)
            return {
              ok: false as const,
              issues: [
                {
                  path: ['mcp', 'closedModules'],
                  message: `Modulo sconosciuto: ${unknown.join(', ')}. Nomi validi: ${names.toSorted().join(', ')}.`,
                },
              ],
            };
          await writeConfigSafely(path, `${JSON.stringify(next, null, 2)}\n`);
          onCoreSaved?.(parsed.data);
          return { ok: true as const, restarting: ctx.restart() };
        }),
      ),
    modules: agentOrLoopbackProcedure
      .meta({
        label: 'Elenca moduli',
        description: 'List modules, their on/off status, and whether they have settings',
      })
      .query(async () => {
        const list = states.list();
        // The notes read the stored slice, so a saved place clears one; the file is only read when a module has a note.
        const file =
          configPath && list.some(({ setupNote }) => setupNote)
            ? await readConfigJson(configPath).catch(() => ({}))
            : {};
        return list.map(({ name, kind, status, reason, schema, setupNote, configPath: at, remote, missingTools }) => ({
          name,
          kind,
          status,
          reason: status === 'off' ? reason : undefined,
          ...(remote ? { remote: true } : {}),
          hasConfig: schema !== undefined && !remote,
          note: status === 'on' ? noteOf(setupNote, getAt(file, at)) : undefined,
          ...(status === 'on' && missingTools && missingTools.length > 0 ? { missingTools: [...missingTools] } : {}),
        }));
      }),

    /** One module's JSON Schema and its stored value, with every secret replaced by `{ set: true }` (or absent). */
    config: agentOrLoopbackProcedure
      .meta({ label: 'Leggi impostazioni', description: 'Read settings for a module' })
      .input(z.object({ module: z.string() }))
      .query(async ({ ctx, input }) => {
        const info = known(input.module);
        if (ctx.client.kind === 'agent') assertOpenToAgents(ctx.config, info.name);
        const path = requirePath();
        const paths = info.schema ? secretPaths(info.schema) : [];
        const file = await readConfigJson(path);
        const rawSlice = getAt(file, info.configPath);
        // Only these modules fill the schema defaults into the page (the rest keep unset fields unset: the example specs rely on it).
        const parsedSlice =
          info.schema && (info.name === 'ia' || info.name === 'calendar')
            ? info.schema.safeParse(rawSlice ?? {})
            : undefined;
        const slice = parsedSlice?.success ? parsedSlice.data : rawSlice;
        return {
          schema: info.schema ? formSchema(info.schema) : null,
          // Without a schema nothing marks the secrets, so only the PC sees the raw slice.
          value: info.schema ? redactSchema(info.schema, slice) : ctx.client.kind === 'agent' ? null : rawSlice,
          secrets: paths,
          hasBackup: (await stat(`${path}.bak`).catch(() => undefined)) !== undefined,
        };
      }),

    save: agentOrLoopbackProcedure
      .meta({
        label: 'Salva impostazioni',
        description: "Save one module's settings and its on/off switch, then restart Hub",
      })
      .input(z.object({ module: z.string(), enabled: z.boolean().optional(), value: z.unknown().optional() }))
      .mutation(({ ctx, input }) =>
        queue.add(async () => {
          const info = known(input.module);
          if (ctx.client.kind === 'agent') assertOpenToAgents(ctx.config, info.name);
          const path = requirePath();
          const file = await readConfigJson(path);
          let next = file;
          if (input.value !== undefined && info.schema) {
            const existing = getAt(file, info.configPath);
            const existingNorm = info.name === 'ia' ? info.schema.safeParse(existing ?? {}) : undefined;
            const restored = restoreSchemaSecrets(
              info.schema,
              input.value,
              existingNorm?.success ? existingNorm.data : existing,
            );
            // IA edits a subset of `assistant` and must preserve `assistant.enabled`.
            const valueToStore =
              info.name === 'ia' && isObject(existing) && isObject(restored) ? { ...existing, ...restored } : restored;
            next = setAt(file, info.configPath, valueToStore);
          }
          const off = new Set(Array.isArray(next.modulesOff) ? next.modulesOff.map(String) : []);
          if (input.enabled === true) off.delete(info.name);
          else if (input.enabled === false) off.add(info.name);
          next = off.size > 0 || 'modulesOff' in next ? { ...next, modulesOff: [...off].toSorted() } : next;

          if (ctx.client.kind === 'agent' || ctx.agentRequest) {
            const beforeRaw = getAt(file, info.configPath);
            const afterRaw = getAt(next, info.configPath);
            const beforeNorm = info.name === 'ia' && info.schema ? info.schema.safeParse(beforeRaw ?? {}) : undefined;
            const afterNorm = info.name === 'ia' && info.schema ? info.schema.safeParse(afterRaw ?? {}) : undefined;
            const manual =
              info.schema &&
              hasManualChanges(
                info.schema,
                beforeNorm?.success ? beforeNorm.data : beforeRaw,
                afterNorm?.success ? afterNorm.data : afterRaw,
              );
            const disablingCore =
              input.enabled === false &&
              ['pairing', 'devices', 'health'].includes(info.name) &&
              !(Array.isArray(file.modulesOff) && file.modulesOff.includes(info.name));
            if (manual || disablingCore)
              throw new TRPCError({ code: 'FORBIDDEN', message: 'These settings require a manual change' });
          }

          const fullParsed = configSchema.safeParse(next);
          const errors: Array<z.ZodError | undefined> = [fullParsed.error];
          // A discovered module's slice is a free record in the core schema: its own schema checks it.
          if (info.kind === 'private' && info.schema)
            errors.push(info.schema.safeParse(getAt(next, info.configPath)).error);
          const issues = errors.flatMap((error) => (error ? issueList(error, info) : []));
          if (issues.length > 0) return { ok: false as const, issues };

          await writeConfigSafely(path, `${JSON.stringify(next, null, 2)}\n`);
          if (info.name === 'ia' && fullParsed.success) onCoreSaved?.(fullParsed.data);
          // IA profile switches and model/tuning edits apply live through readLlmConfig; only module toggle needs restart.
          const restarting = info.name === 'ia' && input.enabled === undefined ? false : ctx.restart();
          return { ok: true as const, restarting };
        }),
      ),

    /** Swap the config file with `<file>.bak` (the version before the last save), then restart. */
    restore: agentOrLoopbackProcedure
      .meta({
        label: 'Ripristina impostazioni',
        description: 'Replace the config file with the version saved before the last change, then restart Hub',
        danger: true,
      })
      .input(z.object({ confirmed: z.literal(true) }))
      .mutation(({ ctx }) =>
        queue.add(async () => {
          const backup = configPath && (await readFileText(`${configPath}.bak`));
          if (!configPath || backup === undefined)
            throw new TRPCError({ code: 'NOT_FOUND', message: 'There is no previous version' });
          // A backup the server cannot start with (a broken hand edit) would leave the service failing on every restart.
          if (!configSchema.safeParse(parseJson(backup)).success)
            throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'The previous version is not a valid config' });
          if (ctx.client.kind === 'agent' || ctx.agentRequest) {
            const before = await readConfigJson(configPath);
            const after = parseJson(backup);
            const off = (value: unknown) =>
              isObject(value) && Array.isArray(value.modulesOff) ? value.modulesOff : [];
            const disablingCore = ['pairing', 'devices', 'health'].some(
              (name) => !off(before).includes(name) && off(after).includes(name),
            );
            const manual =
              hasManualChanges(configSchema, before, after) ||
              states
                .list()
                .some(
                  (info) =>
                    info.schema &&
                    hasManualChanges(info.schema, getAt(before, info.configPath), getAt(after, info.configPath)),
                );
            if (manual || disablingCore)
              throw new TRPCError({ code: 'FORBIDDEN', message: 'These settings require a manual change' });
          }
          await writeConfigSafely(configPath, backup);
          return { restarting: ctx.restart() };
        }),
      ),
  });
}

export function createEnabledRouter(states: ModuleStates) {
  return router({
    enabled: protectedProcedure.query(() =>
      states
        .list()
        .filter(({ status }) => status === 'on')
        .map(({ name }) => name),
    ),
  });
}
