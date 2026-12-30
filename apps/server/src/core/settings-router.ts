import { randomUUID } from 'node:crypto';
import { chmod, copyFile, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { TRPCError } from '@trpc/server';
import PQueue from 'p-queue';
import { z } from 'zod';
import { configSchema, type Config } from './config.ts';
import { invalidFields, type FieldIssue } from './errors.ts';
import { coreAssistantFormSchema, coreConfigSchema } from './config-schema.ts';
import type { ModuleInfo, ModuleStates } from './module-states.ts';
import {
  formSchema,
  getAt,
  hasManualChanges,
  privacyPaths,
  isObject,
  redactSchema,
  restoreSchemaSecrets,
  secretPaths,
  setAt,
} from './settings-config.ts';
import { desc, notInArray } from 'drizzle-orm';
import type { Db } from '../db/index.ts';
import { agentCalls, agents } from '../db/schema.ts';
import { privacyOf, readServerPrivacy, withServerPrivacy, writeServerPrivacy } from './server-privacy.ts';
import { assertOpenToAgents, closedToAgentsText, internalCallers } from './agent-privacy.ts';
import { activeCloud } from '../modules/ia/service.ts';
import { agentOrLoopbackProcedure, loopbackProcedure, protectedProcedure, router } from './trpc.ts';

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

/** The last served and the last refused call of each module by a connected agent, from the 30-day log. */
function agentUses(db: Db) {
  const uses = new Map<string, { used?: AgentUse; refused?: AgentUse }>();
  const rows = db
    .select({ name: agentCalls.name, action: agentCalls.action, result: agentCalls.result, at: agentCalls.createdAt })
    .from(agentCalls)
    .where(notInArray(agentCalls.name, [...internalCallers]))
    .orderBy(desc(agentCalls.id))
    .all();
  for (const { name, action, result, at } of rows) {
    const module = action.split('.')[0] ?? '';
    const entry = uses.get(module) ?? {};
    const kind = result.startsWith('{"error":') && result.includes(closedToAgentsText) ? 'refused' : 'used';
    entry[kind] ??= { name, at: at.getTime() };
    uses.set(module, entry);
  }
  return uses;
}
type AgentUse = { name: string; at: number };

const moduleNames = z.array(z.string().trim().toLowerCase().min(1).max(40)).max(100);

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

function toFieldIssue(issue: z.core.$ZodIssue, path: string[], module?: string): FieldIssue {
  const out: FieldIssue = {
    ...(module !== undefined ? { module } : {}),
    path,
    message: issue.message,
    code: issue.code,
  };
  if ('origin' in issue && typeof issue.origin === 'string') out.origin = issue.origin;
  if ('minimum' in issue && typeof issue.minimum === 'number') out.minimum = issue.minimum;
  if ('maximum' in issue && typeof issue.maximum === 'number') out.maximum = issue.maximum;
  if ('inclusive' in issue && typeof issue.inclusive === 'boolean') out.inclusive = issue.inclusive;
  if ('format' in issue && typeof issue.format === 'string') out.format = issue.format;
  if ('expected' in issue && typeof issue.expected === 'string') out.expected = issue.expected;
  return out;
}

const issueList = (error: z.ZodError, info: ModuleInfo) =>
  error.issues.map((issue) => {
    const full = issue.path.map(String);
    // Relative to the module's own slice, which is what the form shows.
    const inside = info.configPath.every((key, index) => full[index] === key);
    return toFieldIssue(issue, inside ? full.slice(info.configPath.length) : full);
  });

/**
 * Impostazioni. The PC and agents only, reads included: the deck could otherwise read personal values (site URLs, mail accounts,
 * the job profile) over the LAN. A save validates against the full config schema before touching the file.
 */
export function createSettingsRouter({
  states,
  configPath,
  serverPrivacyPath,
  onCoreSaved,
}: {
  states: ModuleStates;
  configPath?: string;
  /** Set only while the PC stands in for the server: its closed modules count on top of the PC's own. */
  serverPrivacyPath?: string;
  onCoreSaved?: (config: Config) => void;
}) {
  const serverPrivacy = async () => (serverPrivacyPath ? readServerPrivacy(serverPrivacyPath) : undefined);
  // A save applied without a restart (IA) must not reopen what the server closed.
  const coreSaved = async (saved: Config) => onCoreSaved?.(withServerPrivacy(saved, await serverPrivacy()));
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

  const unknownModules = (closed: readonly string[], before: readonly string[]) => {
    const names = states.list().map(({ name }) => name);
    const unknown = closed.filter((name) => !before.includes(name) && !names.includes(name));
    return unknown.length > 0
      ? `Modulo sconosciuto: ${unknown.join(', ')}. Nomi validi: ${names.toSorted().join(', ')}.`
      : undefined;
  };

  return router({
    /** Impostazioni > Privacy: who may use each module, the fields modules send there, and where data goes. */
    privacy: loopbackProcedure.meta({ pageOnly: true }).query(async ({ ctx }) => {
      const file = await readConfigJson(requirePath());
      const core = withServerPrivacy(coreConfigSchema.parse(file), await serverPrivacy());
      const uses = agentUses(ctx.db);
      return {
        closedToAgents: core.mcp.closedModules,
        closedToAssistant: core.privacy.closedToAssistant,
        modules: states
          .list()
          .filter(({ status }) => status !== 'off')
          .map(({ name, personalData, schema, configPath: at }) => {
            const fields = schema ? privacyPaths(schema) : [];
            return {
              name,
              holds: personalData?.holds ?? null,
              fields,
              schema: schema && fields.length > 0 ? formSchema(schema) : null,
              // Only the marked fields leave the server: the rest of the slice belongs to the module's own page.
              value: fields.reduce<Record<string, unknown>>(
                (value, path) => setAt(value, path, getAt(getAt(file, at), path)),
                {},
              ),
              used: uses.get(name)?.used ?? null,
              refused: uses.get(name)?.refused ?? null,
            };
          }),
        cloud: activeCloud(core.assistant)?.name ?? null,
        agents: ctx.db.select({ id: agents.id }).from(agents).all().length,
        mcp: core.mcp.enabled,
        backup: core.backup.enabled,
      };
    }),
    /** One write and one restart for the whole page, or nothing at all. */
    savePrivacy: loopbackProcedure
      .meta({ label: 'Salva privacy', description: 'Save who may use each module', pageOnly: true })
      .input(
        z.object({
          closedToAgents: moduleNames,
          closedToAssistant: moduleNames,
          fields: z
            .array(z.object({ module: z.string(), path: z.array(z.string()).min(1), value: z.unknown().optional() }))
            .max(200),
        }),
      )
      .mutation(({ ctx, input }) =>
        queue.add(async () => {
          if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the PC can do this' });
          const path = requirePath();
          const file = await readConfigJson(path);
          const before = withServerPrivacy(coreConfigSchema.parse(file), await serverPrivacy());
          const closedToAgents = [...new Set(input.closedToAgents)].toSorted();
          const closedToAssistant = [...new Set(input.closedToAssistant)].toSorted();
          const unknown =
            unknownModules(closedToAgents, before.mcp.closedModules) ??
            unknownModules(closedToAssistant, before.privacy.closedToAssistant);
          if (unknown) throw invalidFields([{ module: '', path: [], message: unknown }]);
          let next = setAt(file, ['mcp', 'closedModules'], closedToAgents);
          if (closedToAssistant.join() !== before.privacy.closedToAssistant.toSorted().join())
            next = setAt(next, ['privacy'], { closedToAssistant, changedAt: Date.now() });
          const touched = new Set<ModuleInfo>();
          for (const field of input.fields) {
            const info = known(field.module);
            const allowed = info.schema ? privacyPaths(info.schema) : [];
            if (!allowed.some((item) => item.join('\0') === field.path.join('\0')))
              throw new TRPCError({ code: 'BAD_REQUEST', message: 'Not a privacy field' });
            next = setAt(next, [...info.configPath, ...field.path], field.value);
            touched.add(info);
          }
          const parsed = configSchema.safeParse(next);
          const issues = [...touched].flatMap((info) => {
            const own = info.schema?.safeParse(getAt(next, info.configPath)).error;
            return own ? own.issues.map((issue) => toFieldIssue(issue, issue.path.map(String), info.name)) : [];
          });
          if (issues.length === 0 && parsed.error)
            issues.push(...parsed.error.issues.map((issue) => toFieldIssue(issue, issue.path.map(String), '')));
          if (issues.length > 0 || !parsed.success) throw invalidFields(issues);
          await writeConfigSafely(path, `${JSON.stringify(next, null, 2)}\n`);
          if (serverPrivacyPath)
            await writeServerPrivacy(serverPrivacyPath, {
              ...privacyOf(withServerPrivacy(parsed.data, privacyOf(before))),
              closedToAgents,
              closedToAssistant,
            });
          await coreSaved(parsed.data);
          return { ok: true as const, restarting: ctx.restart() };
        }),
      ),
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
            throw invalidFields(parsed.error.issues.map((issue) => toFieldIssue(issue, issue.path.map(String))));
          // A mistyped name would leave the module open while the page says closed. One closed earlier may be gone since.
          const before = editableCoreSchema.parse(file).mcp.closedModules;
          const unknown = unknownModules(parsed.data.mcp.closedModules, before);
          if (unknown) throw invalidFields([{ path: ['mcp', 'closedModules'], message: unknown }]);
          await writeConfigSafely(path, `${JSON.stringify(next, null, 2)}\n`);
          await coreSaved(parsed.data);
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
        return list.map(
          ({
            name,
            kind,
            status,
            reason,
            schema,
            setupNote,
            configPath: at,
            remote,
            missingTools,
            benefit,
            provides,
          }) => {
            const targets = new Set([name, ...(provides ?? [])]);
            const usedBy = list
              .filter(
                (other) =>
                  other.name !== name &&
                  [...(other.requires ?? []), ...Object.keys(other.optional ?? {})].some((dep) => targets.has(dep)),
              )
              .map((other) => other.name);
            return {
              name,
              kind,
              status,
              reason: status === 'off' ? reason : undefined,
              ...(remote ? { remote: true } : {}),
              hasConfig: schema !== undefined && !remote,
              note: status === 'on' ? noteOf(setupNote, getAt(file, at)) : undefined,
              ...(status === 'on' && missingTools && missingTools.length > 0
                ? { missingTools: [...missingTools] }
                : {}),
              ...(benefit !== undefined ? { benefit } : {}),
              ...(usedBy.length > 0 ? { usedBy } : {}),
            };
          },
        );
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
          if (issues.length > 0) throw invalidFields(issues);

          await writeConfigSafely(path, `${JSON.stringify(next, null, 2)}\n`);
          if (info.name === 'ia' && fullParsed.success) await coreSaved(fullParsed.data);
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
