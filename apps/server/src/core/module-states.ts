import { z } from 'zod';

export type ModuleStatus = 'on' | 'off' | 'failed';
export type ModuleOffReason = 'other-node' | 'primary-node';

export type ModuleInfo = {
  name: string;
  /** `public` modules ship with the engine; `private` is every discovered one (the example module included). */
  kind: 'public' | 'private';
  status: ModuleStatus;
  /** Why an off module did not start; absent when switched off through `modulesOff`. */
  reason?: ModuleOffReason;
  /** Present on primary for modules executed on a paired secondary node. */
  remote?: true;
  /** Kept for off and failed modules too: the settings page is where a bad config gets fixed. */
  schema?: z.ZodType;
  /** Where the module's slice sits in the config file: `[name]` for a public module, `['modules', name]` otherwise. */
  configPath: readonly string[];
  /** A short Italian note when the module is on but its config leaves it unusable; `undefined` when nothing is missing. */
  setupNote?: (config: unknown) => string | undefined;
  /** Declared program names absent from PATH on the node running this module. */
  missingTools?: readonly string[];
};

/** What the startup learned about every module, filled by `createAppRouter` and `discoverModules`. */
export function createModuleStates() {
  const infos = new Map<string, ModuleInfo>();
  return {
    set: (info: ModuleInfo) => void infos.set(info.name, info),
    get: (name: string) => infos.get(name),
    list: () => [...infos.values()].toSorted((a, b) => a.name.localeCompare(b.name)),
  };
}
export type ModuleStates = ReturnType<typeof createModuleStates>;

/** A module whose config is absent, `z.undefined()` or `z.unknown()` (any slice, nothing to draw) has nothing to edit. */
export function configSchemaOf(config: z.ZodType | undefined) {
  const empty = config instanceof z.ZodUndefined || config instanceof z.ZodUnknown || config instanceof z.ZodAny;
  return config && !empty ? config : undefined;
}
