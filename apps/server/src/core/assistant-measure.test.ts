import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildServer } from '../server.ts';
import { configSchema } from './config.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';

// Slice D of plan 195: how much tool schema the planning pass sends. Measures what the public modules offer; the
// catalog modules add more on the real server (see the plan's Progress for the numbers there and how to read them).
void test('195 D: tool schema size of the planning prompt, whole and read-only (question turns)', async (t) => {
  const bodies: Array<{ tools: unknown[] }> = [];
  const ask = async (text: string) => {
    const app = buildServer({
      dbPath: ':memory:',
      config: configSchema.parse({ assistant: { enabled: true } }),
      deps: {
        run: createFakeDesktop(),
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
          return Response.json({ prompt_eval_count: 100, message: { content: '', tool_calls: [] } });
        },
      },
    });
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text } });
    await app.close();
  };
  await ask('Spegni la musica');
  await ask('Che ho in agenda lunedì?');
  const [full, readOnly] = bodies.map((body) => ({
    count: body.tools.length,
    bytes: JSON.stringify(body.tools).length,
  }));
  assert.ok(full && readOnly);
  t.diagnostic(
    `command turn: ${full.count} tools, ${full.bytes} bytes of schema (~${Math.round(full.bytes / 3)} tokens)`,
  );
  t.diagnostic(
    `question turn: ${readOnly.count} tools, ${readOnly.bytes} bytes (~${Math.round(readOnly.bytes / 3)} tokens)`,
  );
  // Question turns offer reads only (slice A), so they are always the lighter prompt.
  assert.ok(readOnly.bytes < full.bytes);
});
