import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocket as NodeWebSocket } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { emptyConfig } from './core/config.ts';
import type { createConfirmations } from './core/confirmations.ts';
import { OLLAMA_TAGS_URL } from './core/llm-remote.ts';
import { defineModule } from './core/module.ts';
import { parseSecondaryFrame } from './core/node-protocol.ts';
import { ollamaSystemOneUrl, ollamaUrl } from './core/ollama.ts';
import { ownerProcedure, router } from './core/trpc.ts';
import type { VoiceDeps } from './core/voice.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

const answerSchema = z.object({
  steps: z.array(
    z.object({
      path: z.string(),
      status: z.string(),
      confirmationId: z.string().optional(),
    }),
  ),
  text: z.string().optional(),
  historyId: z.number().int().positive().nullable().optional(),
});

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

void test('A3: assistant on primary plans notes.add through secondary Ollama + Sentinel and redacts secret in primary history', async (t) => {
  const primarySeenUrls: string[] = [];
  const secondarySeenUrls: string[] = [];

  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  const fx = await startNodePairFixture(t, {
    primaryOnConfirmations: (value) => {
      confirmations = value;
    },
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: 'sentinel-model',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    primaryFetch: async (input) => {
      primarySeenUrls.push(requestUrl(input));
      return new Response('unexpected local llm call', { status: 500 });
    },
    secondaryFetch: async (input) => {
      const url = requestUrl(input);
      secondarySeenUrls.push(url);
      if (url === OLLAMA_TAGS_URL) {
        return Response.json({ models: [{ name: 'test-model' }] });
      }
      if (url === ollamaUrl) {
        return Response.json({
          prompt_eval_count: 120,
          message: {
            content: '',
            tool_calls: [{ function: { name: 'notes_add', arguments: { text: 'Comprare latte' } } }],
          },
        });
      }
      if (url === ollamaSystemOneUrl) {
        return Response.json({
          model: 'sentinel-model',
          answers: {
            risk: {
              type: 'choice',
              choice: 'low',
              probabilities: { low: 0.9, medium: 0.1, high: 0 },
              confidence: 0.9,
            },
          },
          usage: { input_tokens: 10, output_tokens: 2 },
        });
      }
      return new Response('', { status: 404 });
    },
  });

  let pending: Array<{ id: string }> = [];
  assert.ok(confirmations);
  t.after(
    confirmations.subscribe((items) => {
      pending = items;
    }),
  );
  const askRes = await fx.primaryCall('POST', 'assistant.ask', { text: 'aggiungi nota token=supersecret' });
  assert.equal(askRes.ok, true);
  const answer = answerSchema.parse(askRes.data);
  assert.equal(answer.steps.length, 1);
  assert.equal(answer.steps[0]?.path, 'notes.add');
  // notes.add is a proposal (step 195): it waits on the primary for the owner's tap.
  assert.equal(answer.steps[0]?.status, 'awaiting confirmation');
  await confirmations.confirm(pending[0]?.id ?? '', { kind: 'loopback' });

  assert.equal(primarySeenUrls.includes(ollamaUrl), false);
  assert.equal(primarySeenUrls.includes(ollamaSystemOneUrl), false);
  assert.equal(secondarySeenUrls.includes(ollamaUrl), true);
  assert.equal(secondarySeenUrls.includes(ollamaSystemOneUrl), true);

  const notesRes = await fx.primaryCall('GET', 'notes.open');
  assert.equal(notesRes.ok, true);
  const notes = z.array(z.object({ text: z.string() })).parse(notesRes.data);
  assert.ok(notes.some((note) => note.text === 'Comprare latte'));

  const historyRes = await fx.primaryCall('GET', 'assistant.history');
  assert.equal(historyRes.ok, true);
  const turns = z.array(z.object({ request: z.string().nullable(), status: z.string() })).parse(historyRes.data);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.request, '[redacted]');
  assert.equal(turns[0]?.status, 'awaiting_confirmation');
});

void test('A3: assistant on primary reads calendar.range from primary fixtures via secondary Ollama', async (t) => {
  let chatCalls = 0;
  const seenToolPayload = z.object({
    messages: z.array(
      z.object({
        role: z.string(),
        content: z.string().optional(),
      }),
    ),
  });
  let observedToolContent = '';

  const fx = await startNodePairFixture(t, {
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    secondaryFetch: async (input, init) => {
      const url = requestUrl(input);
      if (url === OLLAMA_TAGS_URL) {
        return Response.json({ models: [{ name: 'test-model' }] });
      }
      if (url === ollamaUrl) {
        // The prepared Brief also asks this model when the secondary connects; it is not an assistant turn.
        if (typeof init?.body === 'string' && init.body.includes('riepilogo in italiano della giornata'))
          return Response.json({ message: { content: JSON.stringify({ bullets: ['Giornata libera.'] }) } });
        chatCalls += 1;
        if (chatCalls === 1) {
          return Response.json({
            prompt_eval_count: 150,
            message: {
              content: '',
              tool_calls: [
                { function: { name: 'calendar_range', arguments: { from: '2026-12-08', to: '2026-12-08' } } },
              ],
            },
          });
        }
        const rawBody = typeof init?.body === 'string' ? init.body : '';
        const parsedBody = seenToolPayload.parse(JSON.parse(rawBody));
        const toolMsg = parsedBody.messages.find((msg) => msg.role === 'tool');
        observedToolContent = toolMsg?.content ?? '';
        return Response.json({
          prompt_eval_count: 180,
          message: { content: 'Hai Riunione oggi.' },
        });
      }
      return new Response('', { status: 404 });
    },
  });

  const addRes = await fx.primaryCall('POST', 'calendar.add', {
    title: 'Riunione',
    day: '2026-12-08',
    start: '10:00',
    end: '11:00',
  });
  assert.equal(addRes.ok, true);

  const askRes = await fx.primaryCall('POST', 'assistant.ask', { text: 'cosa ho oggi in calendario' });
  assert.equal(askRes.ok, true);
  const answer = answerSchema.parse(askRes.data);
  assert.equal(answer.steps.length, 1);
  assert.equal(answer.steps[0]?.path, 'calendar.range');
  assert.equal(answer.steps[0]?.status, 'done');
  assert.equal(answer.text, 'Hai Riunione oggi.');
  assert.match(observedToolContent, /Riunione/);
});

void test('A2/A3: primary assistant fails with PRECONDITION_FAILED Peer node offline when peer is down while standalone keeps baseFetch', async (t) => {
  const fx = await startNodePairFixture(t, {
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
  });

  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);

  const offlineRes = await fx.primaryCall('POST', 'assistant.ask', { text: 'aggiungi nota test' });
  assert.equal(offlineRes.ok, false);
  if (!offlineRes.ok) {
    assert.equal(offlineRes.code, 'PRECONDITION_FAILED');
    assert.equal(offlineRes.message, 'Peer node offline');
  }

  const standaloneUrls: string[] = [];
  const standalone = buildServer({
    dbPath: ':memory:',
    deps: {
      run: createFakeDesktop(),
      fetch: async (input) => {
        standaloneUrls.push(requestUrl(input));
        return Response.json({
          prompt_eval_count: 80,
          message: {
            content: '',
            tool_calls: [{ function: { name: 'notes_add', arguments: { text: 'Nota standalone' } } }],
          },
        });
      },
    },
    config: {
      ...emptyConfig,
      server: { ...emptyConfig.server, role: 'standalone' },
      assistant: {
        enabled: true,
        model: 'test-model',
        numCtx: 4096,
        decisionModel: '',
        cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
      },
    },
  });
  t.after(() => standalone.close());

  const standaloneRes = await standalone.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ text: 'aggiungi nota locale' }),
  });
  assert.equal(standaloneRes.statusCode, 200);
  assert.deepEqual(standaloneUrls, [ollamaUrl]);
});

void test('A3: dangerous planned tool waits in primary confirmations, rejects deck token when deviceForbidden, and runs once for owner-desk', async (t) => {
  let runs = 0;
  const dangerModule = defineModule({
    name: 'dangerprobe',
    runsOn: 'primary',
    create: () => ({
      router: router({
        wipe: ownerProcedure
          .meta({ label: 'Azione critica', description: 'Run owner-only dangerous action', danger: true })
          .input(z.object({ confirmed: z.literal(true) }))
          .mutation(() => {
            runs += 1;
            return { ok: true };
          }),
      }),
    }),
  });

  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  const fx = await startNodePairFixture(t, {
    testModules: [dangerModule],
    primaryOnConfirmations: (value) => {
      confirmations = value;
    },
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    secondaryFetch: async (input) => {
      const url = requestUrl(input);
      if (url === OLLAMA_TAGS_URL) {
        return Response.json({ models: [{ name: 'test-model' }] });
      }
      if (url === ollamaUrl) {
        return Response.json({
          prompt_eval_count: 100,
          message: {
            content: '',
            tool_calls: [{ function: { name: 'dangerprobe_wipe', arguments: { confirmed: true } } }],
          },
        });
      }
      return new Response('', { status: 404 });
    },
  });

  assert.ok(confirmations);
  const unsubscribe = confirmations.subscribe(() => {}, { kind: 'loopback' });
  t.after(() => unsubscribe());

  async function pairToken(scope: 'deck' | 'owner-desk', deviceName: string) {
    const codeRes = await fx.primaryCall('POST', 'pairing.createCode', { scope });
    assert.equal(codeRes.ok, true);
    const { code } = z.object({ code: z.string() }).parse(codeRes.data);
    const redeemRes = await fx.primaryCall('POST', 'pairing.redeem', { code, deviceName });
    assert.equal(redeemRes.ok, true);
    return z.object({ token: z.string() }).parse(redeemRes.data).token;
  }

  const deckToken = await pairToken('deck', 'Deck');
  const ownerDeskToken = await pairToken('owner-desk', 'Owner Desk');

  const askRes = await fx.primaryCall('POST', 'assistant.ask', { text: 'esegui azione critica dangerprobe' });
  assert.equal(askRes.ok, true);
  const answer = answerSchema.parse(askRes.data);
  assert.equal(answer.steps[0]?.status, 'awaiting confirmation');
  const confirmationId = answer.steps[0]?.confirmationId;
  assert.ok(confirmationId);
  assert.equal(runs, 0);

  const deckConfirm = await fx.primaryCall(
    'POST',
    'confirmations.confirm',
    { id: confirmationId, confirmed: true },
    { remoteAddress: '192.0.2.20', headers: { authorization: `Bearer ${deckToken}` } },
  );
  assert.equal(deckConfirm.ok, false);
  if (!deckConfirm.ok) {
    assert.equal(deckConfirm.code, 'FORBIDDEN');
  }
  assert.equal(runs, 0);

  const ownerConfirm = await fx.primaryCall(
    'POST',
    'confirmations.confirm',
    { id: confirmationId, confirmed: true },
    { remoteAddress: '192.0.2.21', headers: { authorization: `Bearer ${ownerDeskToken}` } },
  );
  assert.equal(ownerConfirm.ok, true);
  assert.equal(runs, 1);
});

void test('A3: direct hold on system.suspend forwards when allowDanger is true while system.powerOff is refused by default denyActions', async (t) => {
  const fx = await startNodePairFixture(t, {
    secondaryRemotePolicy: {
      allowDanger: true,
      denyActions: ['system.powerOff', 'system.reboot'],
    },
  });

  const suspendRes = await fx.primaryCall('POST', 'system.suspend', { confirmed: true });
  assert.equal(suspendRes.ok, true);
  assert.equal(
    fx.secondaryRunCalls.some(({ cmd, args }) => cmd === 'systemctl' && args[0] === 'suspend'),
    true,
  );

  const powerOffRes = await fx.primaryCall('POST', 'system.powerOff', { confirmed: true });
  assert.equal(powerOffRes.ok, false);
  if (!powerOffRes.ok) {
    assert.equal(powerOffRes.code, 'FORBIDDEN');
  }
  assert.equal(
    fx.secondaryRunCalls.some(({ cmd, args }) => cmd === 'systemctl' && args[0] === 'poweroff'),
    false,
  );
});

const voiceStateSchema = z.object({
  phase: z.string(),
  error: z.string().nullable(),
  text: z.string(),
  answer: answerSchema.nullable(),
});

function createFakeVoiceDeps(transcript: string, spoken: string[] = []): VoiceDeps {
  return {
    session: async () => ({
      accept: async () => true,
      transcribe: async () => transcript,
      synthesize: async (text) => {
        spoken.push(text);
        return { samples: new Float32Array(1), sampleRate: 22050 };
      },
      close: async () => {},
    }),
    capture: async function* () {
      yield new Uint8Array(2048);
    },
    play: async () => {},
  };
}

async function waitForVoiceSettled(
  secondaryCall: (method: 'GET' | 'POST', path: string, input?: object) => Promise<{ ok: boolean; data?: unknown }>,
) {
  for (let i = 0; i < 200; i += 1) {
    const res = await secondaryCall('GET', 'voice.state');
    if (res.ok) {
      const state = voiceStateSchema.parse(res.data);
      if (['idle', 'disabled', 'muted', 'error'].includes(state.phase)) return state;
    }
    await sleep(15);
  }
  throw new Error('Timed out waiting for voice turn to settle');
}

void test('B3: voice turn on secondary answers from primary calendar fixtures and records history once on primary only', async (t) => {
  let chatCalls = 0;
  const spoken: string[] = [];

  const fx = await startNodePairFixture(t, {
    captureFrames: true,
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    secondaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    secondaryVoice: { enabled: true, modelDir: '/tmp/voice-fixture', input: 'fixture-source' },
    secondaryVoiceDeps: createFakeVoiceDeps('cosa ho oggi in calendario', spoken),
    secondaryFetch: async (input, init) => {
      const url = requestUrl(input);
      if (url === OLLAMA_TAGS_URL) return Response.json({ models: [{ name: 'test-model' }] });
      if (url === ollamaUrl) {
        // The prepared Brief also asks this model when the secondary connects; it is not an assistant turn.
        if (typeof init?.body === 'string' && init.body.includes('riepilogo in italiano della giornata'))
          return Response.json({ message: { content: JSON.stringify({ bullets: ['Giornata libera.'] }) } });
        chatCalls += 1;
        if (chatCalls === 1) {
          return Response.json({
            prompt_eval_count: 140,
            message: {
              content: '',
              tool_calls: [
                { function: { name: 'calendar_range', arguments: { from: '2026-12-08', to: '2026-12-08' } } },
              ],
            },
          });
        }
        return Response.json({ prompt_eval_count: 170, message: { content: 'Hai Riunione oggi alle 10.' } });
      }
      return new Response('', { status: 404 });
    },
  });

  const addRes = await fx.primaryCall('POST', 'calendar.add', {
    title: 'Riunione',
    day: '2026-12-08',
    start: '10:00',
    end: '11:00',
  });
  assert.equal(addRes.ok, true);

  const startRes = await fx.secondaryCall('POST', 'voice.start', {});
  assert.equal(startRes.ok, true);
  const voiceState = await waitForVoiceSettled(fx.secondaryCall);
  assert.equal(voiceState.phase, 'idle');
  assert.equal(voiceState.error, null);
  assert.equal(voiceState.answer?.steps[0]?.path, 'calendar.range');
  assert.equal(voiceState.answer?.steps[0]?.status, 'done');
  assert.equal(voiceState.answer?.text, 'Hai Riunione oggi alle 10.');
  assert.equal(spoken.length, 1);

  assert.equal(
    fx.capturedFrames.some(
      ({ direction, frame }) =>
        direction === 'secondary->primary' &&
        typeof frame === 'object' &&
        frame !== null &&
        't' in frame &&
        frame.t === 'assistant-ask',
    ),
    true,
  );
  assert.equal(
    fx.capturedFrames.some(
      ({ direction, frame }) =>
        direction === 'primary->secondary' &&
        typeof frame === 'object' &&
        frame !== null &&
        't' in frame &&
        frame.t === 'assistant-res',
    ),
    true,
  );

  const primaryHistoryRes = await fx.primaryCall('GET', 'assistant.history');
  assert.equal(primaryHistoryRes.ok, true);
  const primaryTurns = z
    .array(z.object({ source: z.string(), request: z.string().nullable(), status: z.string() }))
    .parse(primaryHistoryRes.data);
  assert.equal(primaryTurns.length, 1);
  assert.equal(primaryTurns[0]?.source, 'voice');
  assert.equal(primaryTurns[0]?.request, 'cosa ho oggi in calendario');
  assert.equal(primaryTurns[0]?.status, 'success');

  const secondaryHistoryRes = await fx.secondaryCall('GET', 'assistant.history');
  assert.equal(secondaryHistoryRes.ok, true);
  assert.deepEqual(secondaryHistoryRes.data, []);
});

void test('B3: voice.cancel on secondary sends cancel frame and aborts primary assistant ask', async (t) => {
  let ollamaStartedResolve!: () => void;
  const ollamaStarted = new Promise<void>((resolve) => {
    ollamaStartedResolve = resolve;
  });
  let primaryAbortedResolve!: () => void;
  const primaryAborted = new Promise<void>((resolve) => {
    primaryAbortedResolve = resolve;
  });

  const fx = await startNodePairFixture(t, {
    captureFrames: true,
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    secondaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    secondaryVoice: { enabled: true, modelDir: '/tmp/voice-fixture', input: 'fixture-source' },
    secondaryVoiceDeps: createFakeVoiceDeps('annulla questa richiesta'),
    secondaryFetch: async (input, init) => {
      const url = requestUrl(input);
      if (url === OLLAMA_TAGS_URL) return Response.json({ models: [{ name: 'test-model' }] });
      if (url === ollamaUrl) {
        ollamaStartedResolve();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              primaryAbortedResolve();
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      }
      return new Response('', { status: 404 });
    },
  });

  const startRes = await fx.secondaryCall('POST', 'voice.start', {});
  assert.equal(startRes.ok, true);

  await ollamaStarted;
  const cancelRes = await fx.secondaryCall('POST', 'voice.cancel', {});
  assert.equal(cancelRes.ok, true);
  await primaryAborted;

  const askFrame = fx.capturedFrames.find(
    ({ direction, frame }) =>
      direction === 'secondary->primary' &&
      typeof frame === 'object' &&
      frame !== null &&
      't' in frame &&
      frame.t === 'assistant-ask',
  );
  assert.ok(askFrame);
  const askReqId = z.object({ reqId: z.string() }).parse(askFrame.frame).reqId;
  assert.equal(
    fx.capturedFrames.some(
      ({ direction, frame }) =>
        direction === 'secondary->primary' &&
        typeof frame === 'object' &&
        frame !== null &&
        't' in frame &&
        frame.t === 'cancel' &&
        'reqId' in frame &&
        frame.reqId === askReqId,
    ),
    true,
  );
});

void test('B3: link down on secondary falls back to local assistant and records local history', async (t) => {
  const fx = await startNodePairFixture(t, {
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    secondaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    secondaryVoice: { enabled: true, modelDir: '/tmp/voice-fixture', input: 'fixture-source' },
    secondaryVoiceDeps: createFakeVoiceDeps('imposta volume al quaranta'),
    secondaryFetch: async (input) => {
      const url = requestUrl(input);
      if (url === OLLAMA_TAGS_URL) return Response.json({ models: [{ name: 'test-model' }] });
      if (url === ollamaUrl) {
        return Response.json({
          prompt_eval_count: 100,
          message: {
            content: '',
            tool_calls: [{ function: { name: 'audio_setVolume', arguments: { value: 0.4 } } }],
          },
        });
      }
      return new Response('', { status: 404 });
    },
  });

  await fx.stopPrimary();
  await sleep(50);

  const startRes = await fx.secondaryCall('POST', 'voice.start', {});
  assert.equal(startRes.ok, true);
  const state = await waitForVoiceSettled(fx.secondaryCall);
  assert.equal(state.phase, 'idle');
  assert.equal(state.answer?.steps[0]?.path, 'audio.setVolume');
  assert.equal(state.answer?.steps[0]?.status, 'done');

  const audioRes = await fx.secondaryCall('GET', 'audio.state');
  assert.equal(audioRes.ok, true);
  const audio = z.object({ volume: z.number().nullable() }).parse(audioRes.data);
  assert.equal(audio.volume, 0.4);

  const historyRes = await fx.secondaryCall('GET', 'assistant.history');
  assert.equal(historyRes.ok, true);
  const turns = z
    .array(z.object({ source: z.string(), request: z.string().nullable(), status: z.string() }))
    .parse(historyRes.data);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.source, 'voice');
  assert.equal(turns[0]?.status, 'success');
});

void test('B3: assistant-ask is unreachable from /trpc, MCP, and device tokens, and oversize text is rejected by zod', async (t) => {
  const fx = await startNodePairFixture(t, {
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: '',
      cloud: { url: '', model: '', mode: 'fallback', dailyCap: 200 },
    },
    primaryMcp: { ...emptyConfig.mcp, enabled: true },
  });

  // Not exposed on /trpc or registry.list.
  const trpcRes = await fx.primaryCall('POST', 'assistant-ask', { reqId: 'r1', text: 'ciao' });
  assert.equal(trpcRes.ok, false);
  if (!trpcRes.ok) assert.equal(trpcRes.code, 'NOT_FOUND');

  const registryRes = await fx.primaryCall('GET', 'registry.list');
  assert.equal(registryRes.ok, true);
  const actions = z.array(z.object({ path: z.string() })).parse(registryRes.data);
  assert.equal(
    actions.some((a) => a.path.includes('assistant-ask')),
    false,
  );

  // Not exposed on MCP tools/list.
  const addr = fx.primary.server.address();
  assert.ok(addr && typeof addr === 'object');
  const mcpClient = new Client({ name: 'test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`));
  await mcpClient.connect(transport);
  t.after(async () => {
    await mcpClient.close();
  });
  const listedTools = await mcpClient.listTools();
  assert.equal(
    listedTools.tools.some((tool) => tool.name.includes('assistant-ask')),
    false,
  );

  // Paired device token cannot open /node/ws (401) or call assistant.ask (FORBIDDEN).
  const codeRes = await fx.primaryCall('POST', 'pairing.createCode', { scope: 'deck' });
  assert.equal(codeRes.ok, true);
  const { code } = z.object({ code: z.string() }).parse(codeRes.data);
  const redeemRes = await fx.primaryCall('POST', 'pairing.redeem', { code, deviceName: 'Deck' });
  assert.equal(redeemRes.ok, true);
  const deviceToken = z.object({ token: z.string() }).parse(redeemRes.data).token;

  const deviceAsk = await fx.primaryCall(
    'POST',
    'assistant.ask',
    { text: 'ciao' },
    { remoteAddress: '192.0.2.30', headers: { authorization: `Bearer ${deviceToken}` } },
  );
  assert.equal(deviceAsk.ok, false);
  if (!deviceAsk.ok) assert.equal(deviceAsk.code, 'FORBIDDEN');

  await new Promise<void>((resolve, reject) => {
    const ws = new NodeWebSocket(`ws://127.0.0.1:${addr.port}/node/ws`, {
      headers: { Authorization: `Bearer ${deviceToken}` },
    });
    ws.addEventListener('open', () => {
      ws.close();
      reject(new Error('Device token should not be allowed on /node/ws'));
    });
    ws.addEventListener('error', () => resolve());
  });

  // Oversize text (> 300 chars) is refused by zod.
  assert.equal(
    parseSecondaryFrame(JSON.stringify({ t: 'assistant-ask', reqId: 'r-big', text: 'a'.repeat(301) })),
    null,
  );
});
