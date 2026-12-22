import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RegistryAction } from './palette-input.ts';
import { applyEdits, displayValue, proposalFields } from './proposal-fields.ts';

type Schema = NonNullable<RegistryAction['schema']>;

// The input JSON Schema of calendar.add, as registry.list sends it (nullish times arrive as anyOf with null).
const calendarAdd: Schema = {
  type: 'object',
  properties: {
    title: { type: 'string', maxLength: 120 },
    day: { type: 'string' },
    start: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    end: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    kind: { type: 'string', enum: ['event', 'shift'] },
  },
  required: ['title', 'day'],
};

void test('proposalFields draws nullable times and enums, skips ids', () => {
  const fields = proposalFields({
    ...calendarAdd,
    properties: { ...calendarAdd.properties, id: { type: 'string' } },
  });
  assert.deepEqual(
    fields.map(({ name, kind, nullable, required }) => [name, kind, nullable, required]),
    [
      ['title', 'text', false, true],
      ['day', 'text', false, true],
      ['start', 'time', true, false],
      ['end', 'time', true, false],
      ['kind', 'choice', false, false],
    ],
  );
});

void test('applyEdits changes only what was edited, clears nullable fields to null and keeps undrawn ones', () => {
  const fields = proposalFields(calendarAdd);
  const input = { title: 'Colloquio Vetrix', day: '2026-12-14', start: '11:15', extra: { keep: true } };
  assert.deepEqual(
    applyEdits(input, fields, { title: 'Colloquio Vetrix', day: '2026-12-14', start: '14:00', end: '' }),
    {
      title: 'Colloquio Vetrix',
      day: '2026-12-14',
      start: '14:00',
      end: null,
      extra: { keep: true },
    },
  );
});

void test('a millisecond timestamp named ...At is edited as a local date and time', () => {
  const fields = proposalFields({
    type: 'object',
    properties: { key: { type: 'string' }, scheduledAt: { type: 'integer' }, label: { type: 'string' } },
    required: ['key', 'scheduledAt', 'label'],
  });
  assert.deepEqual(
    fields.map((field) => [field.name, field.kind]),
    [
      ['scheduledAt', 'datetime'],
      ['label', 'text'],
    ],
  );
  const edited = applyEdits({ key: 'k', scheduledAt: 1, label: 'x' }, fields, {
    scheduledAt: '2026-12-14T11:15',
    label: 'x',
  });
  assert.equal(edited.scheduledAt, new Date('2026-12-14T11:15').getTime());
  assert.equal(edited.key, 'k');
});

void test('a list of names is shown and edited as one line, never dropped from the card', () => {
  const fields = proposalFields({
    type: 'object',
    properties: { title: { type: 'string' }, with: { type: 'array', items: { type: 'string' } } },
    required: ['title'],
  });
  const names = fields.find((field) => field.name === 'with');
  assert.equal(names?.kind, 'list');
  assert.equal(displayValue(names, ['Nives', 'Ottone']), 'Nives, Ottone');
  const edited = applyEdits({ title: 'Cena', with: ['Nives', 'Ottone'] }, fields, {
    title: 'Cena',
    with: 'Nives, , Fosca ',
  });
  assert.deepEqual(edited.with, ['Nives', 'Fosca']);
});
