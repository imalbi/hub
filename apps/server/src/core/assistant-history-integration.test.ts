import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { createFakeVoice } from '../testing/fake-voice.ts';
import { configSchema } from './config.ts';

process.env.NODE_ENV = 'test';

void test('typed requests retain compound outcomes, unsupported requests, unknown tools, provider and action failures', async (t) => {
  let scenario = 'success';
  let mutations = 0;
  const desktop = createFakeDesktop();
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: async (bin, args, options) => {
        if (args.includes('set-mute')) {
          mutations++;
          if (scenario === 'action_failed') return { code: 1, stdout: '', stderr: 'private driver message' };
        }
        return desktop(bin, args, options);
      },
      fetch: async () => {
        if (scenario === 'model_unavailable') throw new Error('private provider message');
        const names =
          scenario === 'unsupported'
            ? []
            : scenario === 'unknown'
              ? ['invented_tool']
              : scenario === 'success'
                ? ['audio_toggleMicMute', 'audio_toggleMicMute']
                : ['audio_toggleMicMute'];
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: scenario === 'unsupported' ? '' : 'private provider response',
                tool_calls: names.map((name) => ({ function: { name, arguments: {} } })),
              },
            },
          ],
        });
      },
    },
  });
  t.after(() => app.close());
  for (scenario of ['success', 'unsupported', 'unknown', 'model_unavailable', 'action_failed']) {
    const response = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: `request ${scenario}` },
    });
    assert.equal(response.statusCode, 200, response.body);
  }
  const response = await app.inject({ method: 'GET', url: '/trpc/assistant.history' });
  assert.equal(response.statusCode, 200, response.body);
  const rows = response.json().result.data;
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((row: { status: string }) => row.status),
    ['action_failed', 'model_unavailable', 'clarification', 'unsupported', 'success'],
  );
  assert.equal(rows[3].outcome, 'Non so ancora farlo: request unsupported');
  assert.deepEqual(rows[2].unknownTools, ['invented_tool']);
  assert.deepEqual(
    rows[4].actions.map((action: { status: string }) => action.status),
    ['done', 'done'],
  );
  assert.equal(mutations, 3);
  assert.equal(response.body.includes('private driver message'), false);
  assert.equal(response.body.includes('private provider'), false);
  assert.equal(rows[0].captureMs, null);
  assert.equal(rows[0].transcriptionMs, null);
  assert.equal(typeof rows[0].planningMs, 'number');
  assert.equal(typeof rows[0].executionMs, 'number');
  assert.equal(rows[1].executionMs, null);
});

void test('clarification replies update the original turn and deleted turns stay deleted', async (t) => {
  let reply = false;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async () =>
        Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [
                  {
                    function: reply
                      ? { name: 'audio_toggleMicMute', arguments: {} }
                      : { name: 'hub_askClarification', arguments: { question: 'Quale dispositivo?' } },
                  },
                ],
              },
            },
          ],
        }),
    },
  });
  t.after(() => app.close());
  const first = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'cambia il dispositivo' },
  });
  const answer = first.json().result.data;
  assert.equal(typeof answer.historyId, 'number');
  reply = true;
  const payload = {
    text: 'cambia il dispositivo',
    clarification: { question: answer.clarification, reply: 'microfono', historyId: answer.historyId },
  };
  await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload });
  const history = await app.inject({ method: 'GET', url: '/trpc/assistant.history' });
  assert.equal(history.json().result.data.length, 1);
  assert.equal(history.json().result.data[0].reply, 'microfono');
  assert.equal(history.json().result.data[0].status, 'success');
  await app.inject({
    method: 'POST',
    url: '/trpc/assistant.removeHistory',
    payload: { id: answer.historyId, confirmed: true },
  });
  await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload });
  assert.deepEqual((await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data, []);
});

void test('voice capture and typed fallback each save exactly one turn, including capture and recognition failures', async (t) => {
  const fake = createFakeVoice();
  fake.control.delay = 0;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: { enabled: true },
      voice: { enabled: true, input: 'fixture', modelDir: '/tmp/voice-fixture' },
    }),
    deps: {
      run: createFakeDesktop(),
      voice: fake.deps,
      fetch: async () =>
        Response.json({ usage: { prompt_tokens: 100 }, choices: [{ message: { content: '', tool_calls: [] } }] }),
    },
  });
  t.after(() => app.close());
  for (const scenario of ['voice', 'text', 'silence', 'missing']) {
    fake.control.silence = scenario === 'silence';
    fake.control.missing = scenario === 'missing';
    const path = scenario === 'text' ? 'text' : 'start';
    const started = await app.inject({
      method: 'POST',
      url: `/trpc/voice.${path}`,
      payload: path === 'text' ? { text: 'richiesta scritta' } : {},
    });
    assert.equal(started.statusCode, 200, started.body);
    for (let attempt = 0; attempt < 500; attempt++) {
      await setImmediate();
      const state = (await app.inject({ method: 'GET', url: '/trpc/voice.state' })).json().result.data;
      if (state.phase === 'idle' || state.phase === 'error') break;
    }
  }
  const rows = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(rows.length, 4);
  assert.deepEqual(
    rows.map((row: { status: string }) => row.status),
    ['audio_failed', 'recognition_failed', 'unsupported', 'success'],
  );
  assert.deepEqual(
    rows.map((row: { source: string }) => row.source),
    ['voice', 'voice', 'text', 'voice'],
  );
  assert.equal(rows[0].request, null);
  assert.equal(rows[1].request, null);
  assert.equal(rows[2].request, 'richiesta scritta');
  assert.equal(rows[2].captureMs, null);
  assert.equal(rows[2].transcriptionMs, null);
  assert.equal(rows[3].request, 'abbassa il volume');
  assert.equal(typeof rows[3].captureMs, 'number');
  assert.equal(typeof rows[3].transcriptionMs, 'number');
});
