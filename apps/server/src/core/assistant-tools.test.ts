import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { assistantTools, dangerConfirmationHint } from './assistant-tools.ts';

void test('danger action omits confirmed from properties and required without mutating input, and appends hint', () => {
  const rawSchema = {
    type: 'object',
    properties: {
      confirmed: { type: 'boolean', const: true },
    },
    required: ['confirmed'],
  };

  const tools = assistantTools([
    {
      path: 'system.powerOff',
      label: 'Spegni PC',
      description: 'Shut down and power off the PC',
      danger: true,
      schema: rawSchema,
    },
  ]);

  assert.equal(tools.length, 1);
  const tool = tools[0];
  assert.ok(tool);
  assert.equal(tool.function.name, 'system_powerOff');
  assert.equal(tool.function.description, `Spegni PC. Shut down and power off the PC. ${dangerConfirmationHint}`);
  assert.deepEqual(tool.function.parameters, {
    type: 'object',
    properties: {},
  });
  // Input schema must remain unmutated.
  assert.deepEqual(rawSchema.required, ['confirmed']);
  assert.ok('confirmed' in rawSchema.properties);
});

void test('danger action keeps other required fields while removing confirmed', () => {
  const tools = assistantTools([
    {
      path: 'notes.remove',
      label: 'Rimuovi nota',
      description: 'Remove a note.',
      danger: true,
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          confirmed: { type: 'boolean', const: true },
        },
        required: ['id', 'confirmed'],
      },
    },
  ]);

  const tool = tools[0];
  assert.ok(tool);
  assert.equal(tool.function.description, `Rimuovi nota. Remove a note. ${dangerConfirmationHint}`);
  assert.deepEqual(tool.function.parameters, {
    type: 'object',
    properties: {
      id: { type: 'string' },
    },
    required: ['id'],
  });
});

void test('normal action keeps its description and schema; one with no input gets only leftOut', () => {
  const schema = {
    type: 'object',
    properties: {
      label: { type: 'string' },
    },
    required: ['label'],
  };

  const tools = assistantTools([
    {
      path: 'audio.setOutput',
      label: 'Seleziona uscita audio',
      description: 'Switch the default audio output',
      schema,
    },
    {
      path: 'audio.cycleOutput',
      label: 'Cambia uscita audio',
      description: 'Switch to next device',
      danger: false,
      schema: null,
    },
  ]);

  assert.equal(tools[0]?.function.description, 'Seleziona uscita audio. Switch the default audio output');
  assert.deepEqual(tools[0]?.function.parameters, schema);
  assert.equal(tools[1]?.function.description, 'Cambia uscita audio. Switch to next device');
  const none = z.object({ properties: z.record(z.string(), z.unknown()) }).parse(tools[1]?.function.parameters);
  assert.deepEqual(Object.keys(none.properties), ['leftOut']);
});
