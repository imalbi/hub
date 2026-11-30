import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { configSchema } from './config.ts';
import type { createConfirmations } from './confirmations.ts';
import { ollamaSystemOneUrl } from './ollama.ts';
import type { VoiceDeps } from './voice.ts';

process.env.NODE_ENV = 'test';
void test('voice routes refuse devices, reject supplied paths and never register as tools', async () => {
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
  try {
    const created = await app.inject({ method: 'POST', url: '/trpc/pairing.createCode', payload: {} });
    const redeemed = await app.inject({
      method: 'POST',
      url: '/trpc/pairing.redeem',
      remoteAddress: '192.0.2.20',
      payload: { code: created.json().result.data.code, deviceName: 'Fixture phone' },
    });
    const token: string = redeemed.json().result.data.token;
    const agent = await app.inject({ method: 'POST', url: '/trpc/agents.create', payload: { name: 'Fixture agent' } });
    const agentToken: string = agent.json().result.data.token;
    for (const path of ['start', 'text', 'stop', 'cancel', 'mute']) {
      const payload = path === 'text' ? { text: 'test' } : path === 'mute' ? { muted: false } : {};
      const response = await app.inject({
        method: 'POST',
        url: `/trpc/voice.${path}`,
        remoteAddress: '192.0.2.20',
        headers: { authorization: `Bearer ${token}` },
        payload,
      });
      assert.equal(response.statusCode, 403);
      const agentResponse = await app.inject({
        method: 'POST',
        url: `/trpc/voice.${path}`,
        remoteAddress: '192.0.2.21',
        headers: { authorization: `Bearer ${agentToken}` },
        payload,
      });
      // Agent tokens authenticate MCP only; tRPC accepts paired-device tokens.
      assert.equal(agentResponse.statusCode, 401, agentResponse.body);
    }
    const invalid = await app.inject({
      method: 'POST',
      url: '/trpc/voice.start',
      payload: { input: 'arbitrary-source', modelDir: '/tmp/fixture' },
    });
    assert.equal(invalid.statusCode, 400);
    const registry = await app.inject({ method: 'GET', url: '/trpc/registry.list' });
    assert.equal(registry.body.includes('voice.'), false);
  } finally {
    await app.close();
  }
});
for (const scenario of ['no subscriber', 'confirmation', 'sentinel']) {
  const listening = scenario !== 'no subscriber';
  const sentinel = scenario === 'sentinel';
  void test(`voice preserves ${scenario}, bounded model calls and no jobs`, async () => {
    let confirmations: ReturnType<typeof createConfirmations> | undefined;
    const commands: string[][] = [];
    const desktop = createFakeDesktop();
    let calls = 0;
    let spoken = '';
    const voice: VoiceDeps = {
      session: async () => ({
        accept: async () => true,
        transcribe: async () => 'spegni il pc',
        synthesize: async (text) => {
          spoken = text;
          return { samples: new Float32Array(1), sampleRate: 22050 };
        },
        close: async () => {},
      }),
      capture: async function* () {
        yield new Uint8Array(2048);
      },
      play: async () => {},
    };
    const app = buildServer({
      dbPath: ':memory:',
      config: configSchema.parse({
        assistant: { enabled: true, decisionModel: sentinel ? 'decision-test' : '' },
        voice: { enabled: true, input: 'fixture', modelDir: '/tmp/voice-fixture' },
      }),
      deps: {
        onConfirmations: (value) => {
          confirmations = value;
        },
        run: async (bin, args, options) => {
          commands.push([bin, ...args]);
          return desktop(bin, args, options);
        },
        voice,
        fetch: async (url) => {
          calls++;
          if (url === ollamaSystemOneUrl)
            return Response.json({
              model: 'decision-test',
              answers: {
                risk: {
                  type: 'choice',
                  choice: 'high',
                  probabilities: { low: 0.1, medium: 0.1, high: 0.8 },
                  confidence: 0.5,
                },
              },
              usage: { input_tokens: 30, output_tokens: 1 },
            });
          return Response.json({
            prompt_eval_count: 100,
            message: {
              content: '',
              tool_calls: [
                {
                  function: {
                    name: sentinel ? 'audio_toggleMicMute' : 'system_powerOff',
                    arguments: { confirmed: true },
                  },
                },
              ],
            },
          });
        },
      },
    });
    assert.ok(confirmations);
    const unsubscribe = listening ? confirmations.subscribe(() => {}) : () => {};
    try {
      const start = await app.inject({ method: 'POST', url: '/trpc/voice.start', payload: {} });
      assert.equal(start.statusCode, 200);
      let state;
      for (let i = 0; i < 100; i++) {
        await setImmediate();
        state = (await app.inject({ method: 'GET', url: '/trpc/voice.state' })).json().result.data;
        if (state.phase === 'idle' || state.phase === 'error') break;
      }
      assert.equal(calls, sentinel ? 2 : 1);
      assert.equal(state.answer.steps[0].status, listening ? 'awaiting confirmation' : 'failed');
      assert.match(spoken, listening ? /richiede conferma/ : /non riuscito/);
      assert.equal(
        commands.some((call) => call.includes('poweroff') || call.includes('set-mute')),
        false,
      );
      const jobs = await app.inject({ method: 'GET', url: '/trpc/jobs.list' });
      assert.equal(jobs.body.includes('spegni il pc'), false);
      assert.deepEqual(jobs.json().result.data, []);
    } finally {
      unsubscribe();
      await app.close();
    }
  });
}
