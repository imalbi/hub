import { useState } from 'react';
import { createDraftStore, type DraftStore, useDraft } from '../lib/drafts.ts';
import { isObject } from './path.ts';

/** `value` as edited, and `base`: what the server held at that edit, to tell the owner's changes from later ones. */
export type Edit = { base: unknown; value: unknown };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The owner's changes from `base` to `edited`, applied to what the server holds now. A field changed on both sides takes
 * the server's value: a waiting edit never overwrites a change it did not see.
 */
export function rebase(base: unknown, edited: unknown, current: unknown): unknown {
  if (same(current, base)) return edited;
  if (same(edited, base)) return current;
  if (!isObject(base) || !isObject(edited) || !isObject(current)) return current;
  const keys = new Set([...Object.keys(current), ...Object.keys(edited)]);
  return Object.fromEntries(
    [...keys].flatMap((key) => {
      const next = rebase(base[key], edited[key], current[key]);
      return next === undefined ? [] : [[key, next]];
    }),
  );
}

/** The same for a list that is a set of names: what was added and removed, on the list of now. */
export function rebaseNames(base: readonly string[], edited: readonly string[], current: readonly string[]) {
  const kept = current.filter((name) => edited.includes(name) || !base.includes(name));
  return [...kept, ...edited.filter((name) => !base.includes(name) && !current.includes(name))];
}

/** What the server sends in place of a secret: nothing, or "it is set". */
const isMarker = (value: unknown) => value === undefined || (isObject(value) && value.set === true);
const idOf = (item: unknown) => (isObject(item) && typeof item.id === 'string' ? item.id : undefined);

/** `value` with `pick(value, other)` at every place the JSON schema marks as secret. */
function atSecrets(
  schema: unknown,
  value: unknown,
  other: unknown,
  pick: (value: unknown, other: unknown) => unknown,
): unknown {
  if (!isObject(schema)) return value;
  if (schema.secret === true) return pick(value, other);
  let next = value;
  for (const branches of [schema.anyOf, schema.oneOf, schema.allOf])
    if (Array.isArray(branches)) for (const branch of branches) next = atSecrets(branch, next, other, pick);
  if (Array.isArray(next)) {
    const others: unknown[] = Array.isArray(other) ? other : [];
    return next.map((item: unknown, index) => {
      const id = idOf(item);
      const match = id === undefined ? others[index] : others.find((entry) => idOf(entry) === id);
      return atSecrets(schema.items, item, match, pick);
    });
  }
  if (!isObject(next)) return next;
  const properties = isObject(schema.properties) ? schema.properties : {};
  return Object.fromEntries(
    // A stripped key may be left only in `other`, so both are walked.
    [...new Set([...Object.keys(next), ...Object.keys(isObject(other) ? other : {})])].flatMap((key) => {
      const child = next[key];
      const node = Object.hasOwn(properties, key) ? properties[key] : schema.additionalProperties;
      const result = atSecrets(node, child, isObject(other) ? other[key] : undefined, pick);
      return result === undefined ? [] : [[key, result]];
    }),
  );
}

/** What may be kept of an edited value: every typed secret goes back to what the server sent. */
export const withoutSecrets = (schema: unknown, edited: unknown, stored: unknown) =>
  atSecrets(schema, edited, stored, (value, saved) => (isMarker(value) ? value : saved));

/** The kept value with the secrets typed on this page put back. */
export const withTypedSecrets = (schema: unknown, kept: unknown, typed: unknown) =>
  atSecrets(schema, kept, typed, (value, mine) => (isMarker(mine) ? value : mine));

export const createConfigDrafts = () => createDraftStore<Edit | null>();

/** A schema form's value: it waits under `key` while the owner is elsewhere, its secrets only while the form is open. */
export function useConfigDraft(store: DraftStore<Edit | null>, key: string, schema: unknown, stored: unknown) {
  const draft = useDraft(store, key, null);
  const [typed, setTyped] = useState<unknown>(undefined);
  const value = draft.value
    ? withTypedSecrets(schema, rebase(draft.value.base, draft.value.value, stored), typed)
    : stored;
  return {
    value,
    set: (next: unknown) => {
      setTyped(next);
      draft.set({ base: stored, value: withoutSecrets(schema, next, stored) });
    },
    clear: () => {
      setTyped(undefined);
      draft.clear();
    },
  };
}
