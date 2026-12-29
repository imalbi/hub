/* oxlint-disable no-underscore-dangle -- tRPC exposes procedures, inputs and metadata through _def. */
import type { AnyProcedure, AnyRouter } from '@trpc/server';
import { z } from 'zod';
import { capabilityRunsOnSchema } from './remote-policy.ts';
import { protectedProcedure, router } from './trpc.ts';

const metadata = z.object({
  label: z.string().trim().min(1),
  description: z.string().min(1),
  deviceForbidden: z.boolean().optional(),
  danger: z.boolean().default(false),
  pageOnly: z.boolean().default(false),
  ownerOnly: z.boolean().default(false),
  desktopLauncher: z.boolean().default(false),
  assistantRead: z.boolean().default(false),
  assistant: z.boolean().default(true),
  palette: z.boolean().default(true),
  propose: z.boolean().default(false),
  corrects: z.custom<(old: unknown, next: unknown) => boolean>((value) => typeof value === 'function').optional(),
  supersedes: z.custom<(old: unknown, next: unknown) => boolean>((value) => typeof value === 'function').optional(),
  schedulable: z.boolean().default(false),
  runsOn: capabilityRunsOnSchema.optional(),
  job: z.boolean().default(false),
  timeoutMs: z.number().int().positive().optional(),
});

function isProcedure(value: unknown): value is AnyProcedure {
  return typeof value === 'function' && '_def' in value;
}

// tRPC serialization loses named JSON Schema fields behind zod's open index signature.
type SchemaFields = {
  [K in keyof z.core.JSONSchema.BaseSchema as string extends K ? never : K]: z.core.JSONSchema.BaseSchema[K];
};
type RegistrySchema = Omit<SchemaFields, 'properties'> & { properties?: Record<string, RegistrySchema | boolean> };

function inputSchema(inputs: AnyProcedure['_def']['inputs']): RegistrySchema | null {
  if (!inputs.length) return null;
  try {
    const schemas = inputs.map((input) => {
      if (!(input instanceof z.ZodType)) throw new Error('Unsupported parser');
      return z.toJSONSchema(input, { io: 'input' });
    });
    const first = schemas[0];
    if (schemas.length === 1 && first?.type === 'object') return first;
    return { type: 'object', allOf: schemas };
  } catch {
    // An opaque parser stays discoverable, but no generated client may guess its input.
    return { type: 'object', not: {} };
  }
}

export function listActions(app: AnyRouter, hidden?: ReadonlySet<string>) {
  return Object.entries<unknown>(app._def.procedures).flatMap(([path, procedure]) => {
    const moduleName = path.split('.')[0] ?? '';
    if (hidden?.has(moduleName)) return [];
    if (!isProcedure(procedure)) return [];
    const kind = procedure._def.type;
    if (kind !== 'mutation' && kind !== 'query') return [];
    // A private module escapes the repo typecheck: an action with bad metadata is left out, not the whole list.
    const meta = metadata.safeParse(procedure._def.meta);
    return meta.success ? [{ path, kind, ...meta.data, schema: inputSchema(procedure._def.inputs) }] : [];
  });
}

function droppedFields(raw: unknown, parsed: unknown): boolean {
  if (Array.isArray(raw))
    return !Array.isArray(parsed) || raw.some((item, index) => droppedFields(item, parsed[index]));
  if (raw === null || typeof raw !== 'object') return false;
  if (parsed === null || typeof parsed !== 'object') return true;
  return Object.entries(raw).some(
    ([key, value]) => !Object.hasOwn(parsed, key) || droppedFields(value, Reflect.get(parsed, key)),
  );
}

// Preflight uses the real parsers, including refinements, without entering middleware or a resolver.
export async function validateActionInput(app: AnyRouter, path: string, input: Record<string, unknown>) {
  const procedure: unknown = app._def.procedures[path];
  if (!isProcedure(procedure)) throw new Error('Unknown action');
  const inputs = procedure._def.inputs;
  if (inputSchema(inputs)?.not) throw new Error('Unsupported parser');
  if (!inputs.length && Object.keys(input).length) throw new Error('Unexpected input');
  let parsed: Record<string, unknown> = {};
  for (const parser of inputs) {
    if (!(parser instanceof z.ZodType)) throw new Error('Unsupported parser');
    const result: unknown = await parser.parseAsync(input);
    if (result === null || typeof result !== 'object' || Array.isArray(result))
      throw new Error('Unsupported action input');
    parsed = { ...parsed, ...result };
  }
  // Zod objects may strip unknown fields. A model's invented field must instead invalidate the plan.
  if (droppedFields(input, parsed)) throw new Error('Unexpected input fields');
}

export function createRegistryRouter(
  app: () => AnyRouter,
  hidden: () => ReadonlySet<string> | Promise<ReadonlySet<string>> = () => new Set(),
) {
  return router({
    list: protectedProcedure.query(async () => listActions(app(), await hidden()).filter((action) => !action.pageOnly)),
  });
}
