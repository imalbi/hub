import type { RegistryAction } from './palette-input.ts';

type Schema = NonNullable<RegistryAction['schema']>;
type Property = NonNullable<Schema['properties']>[string];

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? { ...value } : {};
}

/** A field of a proposal that the owner may edit; anything else stays in the input as it came. */
export type ProposalField = {
  name: string;
  kind: 'text' | 'time' | 'number' | 'datetime' | 'choice' | 'list';
  required: boolean;
  nullable: boolean;
  options: string[];
  maxLength: number | undefined;
};

// A zod `.nullish()` arrives in JSON Schema as anyOf [X, null]; the palette cannot draw it, a proposal must.
function unwrap(property: Property): { schema: Exclude<Property, boolean>; nullable: boolean } | null {
  if (typeof property !== 'object') return null;
  if (!property.anyOf) return { schema: property, nullable: false };
  const rest = property.anyOf.filter((item) => item.type !== 'null');
  const [only] = rest;
  if (rest.length !== 1 || !only || only.anyOf || only.oneOf || only.allOf) return null;
  return { schema: only, nullable: rest.length !== property.anyOf.length };
}

const HIDDEN = new Set(['id', 'key', 'seriesId', 'personId', 'eventId', 'confirmed']);

export function proposalFields(schema: RegistryAction['schema']): ProposalField[] {
  if (!schema || schema.type !== 'object' || !schema.properties) return [];
  const fields: ProposalField[] = [];
  for (const [name, property] of Object.entries(schema.properties)) {
    const unwrapped = unwrap(property);
    if (!unwrapped || HIDDEN.has(name)) continue;
    const { schema: field, nullable } = unwrapped;
    const type = String(field.type);
    const base = {
      name,
      required: schema.required?.includes(name) ?? false,
      nullable,
      options: [] as string[],
      maxLength: field.maxLength,
    };
    if (field.enum) fields.push({ ...base, kind: 'choice', options: field.enum.map(String) });
    else if (type === 'string') fields.push({ ...base, kind: /^(start|end|time)$/.test(name) ? 'time' : 'text' });
    // An integer named `...At` is a millisecond timestamp (Lavoro's `scheduledAt`): edited as a date and time.
    else if (type === 'integer' && name.endsWith('At')) fields.push({ ...base, kind: 'datetime' });
    // Names ("Con chi"): shown and edited as one line with commas.
    else if (
      type === 'array' &&
      typeof field.items === 'object' &&
      'type' in field.items &&
      field.items.type === 'string'
    )
      fields.push({ ...base, kind: 'list', maxLength: undefined });
    else if (type === 'integer' || type === 'number') fields.push({ ...base, kind: 'number' });
  }
  return fields;
}

function scalarText(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
}

const pad = (value: number) => String(value).padStart(2, '0');

/** The text an input shows for the proposed value. */
export function fieldText(field: ProposalField, value: unknown): string {
  if (value === undefined || value === null) return '';
  if (field.kind === 'datetime' && typeof value === 'number') {
    const date = new Date(value);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  if (field.kind === 'list' && Array.isArray(value)) return value.map(scalarText).join(', ');
  return scalarText(value);
}

/** The proposal's input with the owner's edits applied; fields the form cannot draw keep their value. */
export function applyEdits(
  input: Record<string, unknown>,
  fields: readonly ProposalField[],
  values: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const edited = { ...input };
  for (const field of fields) {
    const text = (values[field.name] ?? '').trim();
    if (text === '') {
      if (field.nullable) edited[field.name] = null;
      else delete edited[field.name];
    } else if (field.kind === 'number') edited[field.name] = Number(text);
    else if (field.kind === 'list')
      edited[field.name] = text
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    else if (field.kind === 'datetime') edited[field.name] = new Date(text).getTime();
    else edited[field.name] = text;
  }
  return edited;
}

/** The fields the edit form draws: those the proposal carries and the required ones (the board shows no empty extras). */
export function editableFields(fields: readonly ProposalField[], input: Readonly<Record<string, unknown>>) {
  return fields.filter((field) => field.required || (input[field.name] ?? null) !== null);
}

/** A readable value for the details list. */
export function displayValue(field: ProposalField | undefined, value: unknown): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year = 0, month = 1, day = 1] = value.split('-').map(Number);
    return new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long' }).format(
      new Date(year, month - 1, day),
    );
  }
  if (field?.kind === 'datetime' && typeof value === 'number')
    return new Intl.DateTimeFormat('it-IT', { dateStyle: 'full', timeStyle: 'short' }).format(value);
  if (field?.kind === 'list') return fieldText(field, value);
  return typeof value === 'object' ? JSON.stringify(value) : scalarText(value);
}
