/**
 * What may be written to the device so the app opens with it (`lib/persist.ts`). An allowlist: a query that no entry
 * names is never stored. A module lists its own under `ModuleUI.keeps`, always under its own name.
 */
export type Keeps = Record<string, true | ((data: unknown) => boolean)>;

/** Read by the shell and the core widgets, which no module UI declares. */
export const CORE_KEPT: Keeps = { 'modules.enabled': true, 'layout.get': true, 'pomodoro.today': true };

/** The names at the start of a key: tRPC's `[['study'], ['active'], {input}]` and a hand-written `['lavoro', 'list']`. */
export function keyPath(queryKey: readonly unknown[]): string[] {
  const path: string[] = [];
  for (const part of queryKey) {
    const names: unknown[] = Array.isArray(part) ? part : [part];
    if (!names.every((name) => typeof name === 'string')) break;
    path.push(...names);
  }
  return path;
}

/** The entries of the core and of every module, by full dotted path. */
export function keptEntries(modules: readonly { name: string; keeps?: Keeps }[]): Keeps {
  const own = modules.flatMap(({ name, keeps }) =>
    Object.entries(keeps ?? {}).map(([path, rule]) => [`${name}.${path}`, rule] as const),
  );
  return { ...CORE_KEPT, ...Object.fromEntries(own) };
}

export function isKept(entries: Keeps, queryKey: readonly unknown[], data: unknown): boolean {
  const path = keyPath(queryKey);
  for (let length = path.length; length > 0; length--) {
    const name = path.slice(0, length).join('.');
    if (!Object.hasOwn(entries, name)) continue;
    const rule = entries[name];
    return rule === true || (rule?.(data) ?? false);
  }
  return false;
}

/** Every shape a key with this path can start with, for `setQueryDefaults`, which matches keys element by element. */
export function keyPrefixes(path: string): unknown[][] {
  const [first = '', ...rest] = path.split('.');
  return [[[first, ...rest]], [[first], rest], [first, ...rest]];
}
