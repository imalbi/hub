import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { z } from 'zod';
import { hasManualChanges } from './settings-config.ts';

void test('manual and secret values cannot change, including inside arrays and union branches', () => {
  const schema = z.object({
    items: z.array(z.object({ password: z.string().meta({ secret: true }), name: z.string() })),
    host: z.string().meta({ manual: true }),
    ordinary: z.string(),
  });
  const stored = { items: [{ password: 'old', name: 'a' }], host: 'localhost', ordinary: 'before' };
  assert.equal(hasManualChanges(schema, stored, { ...stored, ordinary: 'after' }), false);
  assert.equal(hasManualChanges(schema, stored, { ...stored, host: 'other' }), true);
  assert.equal(hasManualChanges(schema, stored, { ...stored, items: [{ password: 'new', name: 'a' }] }), true);
  assert.equal(hasManualChanges(schema, stored, { ...stored, items: [] }), true);
});

void test('secret values in arrays are redacted and placeholders restore their original values', async () => {
  const { redactSchema, restoreSchemaSecrets } = await import('./settings-config.ts');
  const schema = z.object({ items: z.array(z.object({ token: z.string().meta({ secret: true }), name: z.string() })) });
  const value = { items: [{ token: 'secret', name: 'before' }] };
  const redacted = redactSchema(schema, value);
  assert.deepEqual(redacted, { items: [{ token: { set: true }, name: 'before' }] });
  assert.deepEqual(restoreSchemaSecrets(schema, redacted, value), value);
});

void test('secret record values are redacted, restored and cannot be changed by an agent', async () => {
  const { redactSchema, restoreSchemaSecrets } = await import('./settings-config.ts');
  const schema = z.object({ keys: z.record(z.string(), z.string().meta({ secret: true })) });
  const stored = { keys: { first: 'secret' } };
  const redacted = { keys: { first: { set: true } } };
  assert.deepEqual(redactSchema(schema, stored), redacted);
  assert.deepEqual(restoreSchemaSecrets(schema, redacted, stored), stored);
  assert.equal(hasManualChanges(schema, stored, { keys: { first: 'changed' } }), true);
});

void test('empty or whitespace secrets are treated as unset by redactSchema and redact', async () => {
  const { redact, redactSchema } = await import('./settings-config.ts');
  const schema = z.object({
    cloud: z.object({
      apiKey: z.string().optional().meta({ secret: true }),
      url: z.string(),
    }),
  });
  assert.deepEqual(redactSchema(schema, { cloud: { apiKey: '', url: 'https://x' } }), {
    cloud: { url: 'https://x' },
  });
  assert.deepEqual(redactSchema(schema, { cloud: { apiKey: '   ', url: 'https://x' } }), {
    cloud: { url: 'https://x' },
  });
  assert.deepEqual(redactSchema(schema, { cloud: { apiKey: 'sk-123', url: 'https://x' } }), {
    cloud: { apiKey: { set: true }, url: 'https://x' },
  });
  assert.deepEqual(redact({ cloud: { apiKey: '', url: 'https://x' } }, [['cloud', 'apiKey']]), {
    cloud: { url: 'https://x' },
  });
  assert.deepEqual(redact({ cloud: { apiKey: '   ', url: 'https://x' } }, [['cloud', 'apiKey']]), {
    cloud: { url: 'https://x' },
  });
  assert.deepEqual(redact({ cloud: { apiKey: 'sk-123', url: 'https://x' } }, [['cloud', 'apiKey']]), {
    cloud: { apiKey: { set: true }, url: 'https://x' },
  });
});

void test('id-keyed array items match secrets by id when omitting, reordering, or deleting', async () => {
  const { redactSchema, restoreSchemaSecrets } = await import('./settings-config.ts');
  const schema = z.object({
    profiles: z.array(
      z.object({
        id: z.string(),
        url: z.string().meta({ manual: true }),
        apiKey: z.string().optional().meta({ secret: true }),
      }),
    ),
  });
  const stored = {
    profiles: [
      { id: 'nvidia', url: 'https://nvidia.test/v1', apiKey: 'sk-nvidia-1' },
      { id: 'groq', url: 'https://groq.test/v1', apiKey: 'sk-groq-2' },
    ],
  };

  assert.deepEqual(redactSchema(schema, stored), {
    profiles: [
      { id: 'nvidia', url: 'https://nvidia.test/v1', apiKey: { set: true } },
      { id: 'groq', url: 'https://groq.test/v1', apiKey: { set: true } },
    ],
  });

  // Omitting apiKey or passing { set: true } keeps each item's own key even if reordered or first item removed.
  assert.deepEqual(
    restoreSchemaSecrets(
      schema,
      {
        profiles: [
          { id: 'groq', url: 'https://groq.test/v1' },
          { id: 'custom', url: 'https://custom.test/v1' },
        ],
      },
      stored,
    ),
    {
      profiles: [
        { id: 'groq', url: 'https://groq.test/v1', apiKey: 'sk-groq-2' },
        { id: 'custom', url: 'https://custom.test/v1' },
      ],
    },
  );

  // Replacing one item's key leaves the other item's key untouched.
  assert.deepEqual(
    restoreSchemaSecrets(
      schema,
      {
        profiles: [
          { id: 'nvidia', url: 'https://nvidia.test/v1', apiKey: { set: true } },
          { id: 'groq', url: 'https://groq.test/v1', apiKey: 'sk-groq-new' },
        ],
      },
      stored,
    ),
    {
      profiles: [
        { id: 'nvidia', url: 'https://nvidia.test/v1', apiKey: 'sk-nvidia-1' },
        { id: 'groq', url: 'https://groq.test/v1', apiKey: 'sk-groq-new' },
      ],
    },
  );

  // Changing url or apiKey is detected as manual by id, while reordering alone is not.
  assert.equal(hasManualChanges(schema, stored, { profiles: [stored.profiles[1], stored.profiles[0]] }), false);
  assert.equal(
    hasManualChanges(schema, stored, {
      profiles: [
        { id: 'nvidia', url: 'https://evil.test/v1', apiKey: 'sk-nvidia-1' },
        { id: 'groq', url: 'https://groq.test/v1', apiKey: 'sk-groq-2' },
      ],
    }),
    true,
  );
});
