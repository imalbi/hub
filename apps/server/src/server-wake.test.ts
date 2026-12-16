import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { configSchema } from './core/config.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';

void test('server starts wake without a browser, retains confirmation policy and closes idle capture', async (t) => {
  let detectors = 0;
  let openCaptures = 0;
  let closedDetectors = 0;
  let modelCalls = 0;
  let spoken = '';
  const commands: string[] = [];
  const desktop = createFakeDesktop();
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: { enabled: true },
      voice: {
        enabled: true,
        modelDir: '/tmp/voice-fixture',
        input: 'fixture',
        wake: { enabled: true, modelDir: '/tmp/wake-fixture' },
      },
    }),
    deps: {
      run: (bin, args, options) => {
        commands.push(bin, ...args);
        return desktop(bin, args, options);
      },
      fetch: async () => {
        modelCalls++;
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ function: { name: 'system_powerOff', arguments: { confirmed: true } } }],
              },
            },
          ],
        });
      },
      voice: {
        wake: async () => {
          const hit = ++detectors === 1;
          return {
            accept: async () => hit,
            close: async () => {
              closedDetectors++;
            },
          };
        },
        session: async () => ({
          accept: async () => true,
          transcribe: async () => 'spegni il pc',
          synthesize: async (text) => {
            spoken = text;
            return { samples: new Float32Array(1), sampleRate: 22050 };
          },
          close: async () => {},
        }),
        capture: async function* (_source, signal) {
          openCaptures++;
          try {
            yield new Uint8Array(2048);
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener('abort', () => resolve(), { once: true });
            });
          } finally {
            openCaptures--;
          }
        },
        play: async () => {},
      },
    },
  });
  t.after(() => app.close());
  await app.ready();
  for (let i = 0; i < 100; i++) {
    if (detectors >= 2) break;
    await setImmediate();
  }
  assert.equal(modelCalls, 1);
  assert.equal(detectors, 2);
  assert.equal(openCaptures, 1);
  assert.match(spoken, /non riuscito/u);
  assert.equal(commands.includes('poweroff'), false);
  const state = await app.inject({ method: 'GET', url: '/trpc/voice.state' });
  assert.equal(state.json().result.data.answer.steps[0].status, 'failed');
  await app.close();
  assert.equal(openCaptures, 0);
  assert.equal(closedDetectors, 2);
});
