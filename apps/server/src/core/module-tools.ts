import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { toolNameSchema } from './tool-name.ts';

export type ToolLookup = (name: string) => boolean;

/** Checks whether a plain program name resolves to an executable regular file in PATH without running it. */
export function hasToolInPath(name: string, pathEnv = process.env.PATH ?? ''): boolean {
  if (!toolNameSchema.safeParse(name).success) return false;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      // Missing, unreadable or non-executable entry in this PATH segment.
    }
  }
  return false;
}

export function findMissingTools(tools: readonly string[] | undefined, lookup: ToolLookup = hasToolInPath): string[] {
  if (!tools || tools.length === 0) return [];
  return [...new Set(tools)].filter((tool) => !lookup(tool));
}
