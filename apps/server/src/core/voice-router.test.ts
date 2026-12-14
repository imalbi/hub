import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { configSchema } from './config.ts';
import type { createConfirmations } from './confirmations.ts';
import { ollamaSystemOneUrl } from './ollama.ts';
import { protectedProcedure, router } from './trpc.ts';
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

    // voice.transcribeClip refuses deck devices and agents on standalone too.
    const clipPayload = {
      audioBase64: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]).toString('base64'),
      mimeType: 'audio/webm',
      durationMs: 1000,
    };
    const clipDeck = await app.inject({
      method: 'POST',
      url: '/trpc/voice.transcribeClip',
      remoteAddress: '192.0.2.20',
      headers: { authorization: `Bearer ${token}` },
      payload: clipPayload,
    });
    assert.equal(clipDeck.statusCode, 403);
    const clipAgent = await app.inject({
      method: 'POST',
      url: '/trpc/voice.transcribeClip',
      remoteAddress: '192.0.2.21',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: clipPayload,
    });
    assert.equal(clipAgent.statusCode, 401);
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
        transcribe: async () => 'audio e spegni il pc',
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

void test('voice.onState carries music options and voice.text clarification plays the chosen song in the same history row', async (t) => {
  const played: string[] = [];
  const voice: VoiceDeps = {
    session: async () => ({
      accept: async () => true,
      transcribe: async () => "metti su d'autobank",
      synthesize: async () => ({ samples: new Float32Array(1), sampleRate: 22050 }),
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
      assistant: { enabled: true },
      voice: { enabled: true, input: 'fixture', modelDir: '/tmp/voice-fixture' },
    }),
    deps: {
      run: createFakeDesktop(),
      voice,
      testRouters: {
        music: router({
          playByName: protectedProcedure
            .meta({ label: 'Riproduci per nome', description: 'Search and play a track in Hub music player only.' })
            .input(z.object({ query: z.string().trim().min(1).max(200) }))
            .mutation(({ input }) => {
              if (input.query === 'Autobahn (2009 Remaster) - Kraftwerk') {
                played.push('s1');
                return {
                  status: 'playing' as const,
                  song: { id: 's1', title: 'Autobahn (2009 Remaster)', artist: 'Kraftwerk' },
                };
              }
              return {
                status: 'multiple' as const,
                query: input.query,
                matches: [
                  { id: 's1', title: 'Autobahn (2009 Remaster)', artist: 'Kraftwerk' },
                  { id: 's2', title: 'Stigmates', artist: 'SCH' },
                ],
              };
            }),
        }),
      },
      fetch: async (_url, init) => {
        const body = z
          .object({ messages: z.array(z.object({ content: z.string() })) })
          .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        const last = body.messages.at(-1)?.content ?? '';
        const query = last === 'Autobahn (2009 Remaster) - Kraftwerk' ? last : "d'autobank";
        return Response.json({
          prompt_eval_count: 150,
          message: {
            content: '',
            tool_calls: [{ function: { name: 'music_playByName', arguments: { query } } }],
          },
        });
      },
    },
  });
  const port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, { headers: { Origin: 'http://127.0.0.1:5173' } });
  const stateMessageSchema = z.object({
    result: z.object({
      type: z.literal('data'),
      data: z.object({
        phase: z.string().optional(),
        answer: z
          .object({
            clarification: z.string().optional(),
            options: z.array(z.unknown()).optional(),
            text: z.string().optional(),
            historyId: z.number().nullable().optional(),
          })
          .nullable()
          .optional(),
      }),
    }),
  });
  const received: Array<z.infer<typeof stateMessageSchema>['result']['data']> = [];
  ws.addEventListener('message', (event) => {
    const parsed = stateMessageSchema.safeParse(JSON.parse(String(event.data)));
    if (parsed.success) received.push(parsed.data.result.data);
  });
  t.after(async () => {
    ws.close();
    await app.close();
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')), { once: true });
  });
  ws.send(JSON.stringify({ id: 1, method: 'subscription', params: { path: 'voice.onState' } }));
  for (let i = 0; i < 100 && received.length === 0; i++) await setImmediate();

  const start = await app.inject({ method: 'POST', url: '/trpc/voice.start', payload: {} });
  assert.equal(start.statusCode, 200, start.body);
  for (let i = 0; i < 200; i++) {
    await setImmediate();
    if (received.at(-1)?.phase === 'idle' && received.at(-1)?.answer) break;
  }
  const firstAnswer = received.at(-1)?.answer;
  assert.ok(firstAnswer?.clarification);
  assert.deepEqual(firstAnswer.options, [
    { label: 'Autobahn (2009 Remaster)', detail: 'Kraftwerk', reply: 'Autobahn (2009 Remaster) - Kraftwerk' },
    { label: 'Stigmates', detail: 'SCH', reply: 'Stigmates - SCH' },
  ]);

  const reply = await app.inject({
    method: 'POST',
    url: '/trpc/voice.text',
    payload: {
      text: "metti su d'autobank",
      clarification: {
        question: firstAnswer.clarification,
        reply: 'Autobahn (2009 Remaster) - Kraftwerk',
        historyId: firstAnswer.historyId,
      },
    },
  });
  assert.equal(reply.statusCode, 200, reply.body);
  for (let i = 0; i < 200; i++) {
    await setImmediate();
    if (received.at(-1)?.phase === 'idle' && received.at(-1)?.answer?.text) break;
  }
  assert.deepEqual(played, ['s1']);
  assert.equal(received.at(-1)?.answer?.text, 'Riproduco "Autobahn (2009 Remaster)" di Kraftwerk.');
  assert.equal(received.at(-1)?.answer?.options, undefined);

  const history = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'success');
  assert.equal(history[0].reply, 'Autobahn (2009 Remaster) - Kraftwerk');
});

void test('voice turns default to currentConversationId and accept an explicit conversationId', async () => {
  const seenContexts: string[][] = [];
  const voice: VoiceDeps = {
    session: async () => ({
      accept: async () => true,
      transcribe: async () => 'voce automatica',
      synthesize: async () => ({ samples: new Float32Array(1), sampleRate: 22050 }),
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
      assistant: { enabled: true },
      voice: { enabled: true, input: 'fixture', modelDir: '/tmp/voice-fixture' },
    }),
    deps: {
      run: createFakeDesktop(),
      voice,
      fetch: async (_url, init) => {
        const body = z
          .object({ messages: z.array(z.object({ role: z.string(), content: z.string() })) })
          .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        seenContexts.push(body.messages.filter((msg) => msg.role !== 'system').map((msg) => msg.content));
        return Response.json({
          prompt_eval_count: 80,
          message: {
            content: '',
            tool_calls: [{ function: { name: 'hub_answer', arguments: { text: 'Fatto.' } } }],
          },
        });
      },
    },
  });
  try {
    const convRes = await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' });
    const currentId: string = convRes.json().result.data.conversationId;

    // Server-side/default voice.start with no conversationId attaches currentConversationId.
    const startRes = await app.inject({ method: 'POST', url: '/trpc/voice.start', payload: {} });
    assert.equal(startRes.statusCode, 200, startRes.body);
    for (let i = 0; i < 100; i++) {
      await setImmediate();
      const s = (await app.inject({ method: 'GET', url: '/trpc/voice.state' })).json().result.data;
      if (s.phase === 'idle') break;
    }

    // Explicit voice.text with conversationId lands in the same conversation and replays context.
    const textRes = await app.inject({
      method: 'POST',
      url: '/trpc/voice.text',
      payload: { text: 'seguito vocale', conversationId: currentId },
    });
    assert.equal(textRes.statusCode, 200, textRes.body);
    for (let i = 0; i < 100; i++) {
      await setImmediate();
      const s = (await app.inject({ method: 'GET', url: '/trpc/voice.state' })).json().result.data;
      if (s.phase === 'idle') break;
    }

    const updated = (await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' })).json().result.data;
    assert.equal(updated.conversationId, currentId);
    assert.deepEqual(
      updated.turns.map((turn: { request: string | null }) => turn.request),
      ['voce automatica', 'seguito vocale'],
    );
    assert.deepEqual(seenContexts[1], ['voce automatica', 'Fatto.', 'seguito vocale']);
  } finally {
    await app.close();
  }
});
