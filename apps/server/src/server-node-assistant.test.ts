import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { emptyConfig } from './core/config.ts';
import type { createConfirmations } from './core/confirmations.ts';
import { OLLAMA_TAGS_URL } from './core/llm-remote.ts';
import { defineModule } from './core/module.ts';
import { ollamaSystemOneUrl, ollamaUrl } from './core/ollama.ts';
import { ownerProcedure, router } from './core/trpc.ts';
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

  const fx = await startNodePairFixture(t, {
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 4096,
      decisionModel: 'sentinel-model',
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

  const askRes = await fx.primaryCall('POST', 'assistant.ask', { text: 'aggiungi nota token=supersecret' });
  assert.equal(askRes.ok, true);
  const answer = answerSchema.parse(askRes.data);
  assert.equal(answer.steps.length, 1);
  assert.equal(answer.steps[0]?.path, 'notes.add');
  assert.equal(answer.steps[0]?.status, 'done');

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
  assert.equal(turns[0]?.status, 'success');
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
    },
    secondaryFetch: async (input, init) => {
      const url = requestUrl(input);
      if (url === OLLAMA_TAGS_URL) {
        return Response.json({ models: [{ name: 'test-model' }] });
      }
      if (url === ollamaUrl) {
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
      assistant: { enabled: true, model: 'test-model', numCtx: 4096, decisionModel: '' },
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

  const askRes = await fx.primaryCall('POST', 'assistant.ask', { text: 'esegui azione critica' });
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
