import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { openDb } from '../db/index.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { requestedModules } from './assistant-guard.ts';
import { createDeviceSockets } from './auth.ts';
import { configSchema, emptyConfig } from './config.ts';
import { iaSettingsSchema } from './config-schema.ts';
import type { createConfirmations } from './confirmations.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { createModuleStates } from './module-states.ts';
import { localUrl } from './llm-http.ts';
import { peerOffline } from './errors.ts';
import { createSettingsRouter } from './settings-router.ts';

const cloudUrl = 'https://cloud.test/openai/v1';
const secretKey = 'sk-test-never-logged';
const limitCopy = 'Limite del modello cloud raggiunto per oggi.';
const plan = { title: 'Dentista', day: '2026-12-14', start: '09:00' };
const bodySchema = z.object({
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});
const askSchema = z.object({
  result: z.object({
    data: z.object({
      steps: z.array(z.object({ status: z.string() })),
      text: z.string().optional(),
      cloud: z.boolean().optional(),
    }),
  }),
});

type CloudHandler = (call: number, init?: RequestInit) => Response | Promise<Response>;
type Cloud = 'plan' | 'read' | 'text' | 'error' | 429 | CloudHandler;

function setup(options: {
  mode?: 'fallback' | 'preferred';
  perMinute?: number;
  apiKey?: string;
  pc: 'offline' | 'plan';
  cloud?: Cloud;
}) {
  const calls = { pc: 0, cloud: 0 };
  const cloudBodies: unknown[] = [];
  const cloudHeaders: Array<Record<string, string>> = [];
  const warnings: Array<Record<string, unknown>> = [];
  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  let pending: unknown[] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: {
        enabled: true,
        cloud: {
          url: cloudUrl,
          apiKey: options.apiKey ?? secretKey,
          model: 'cloud-model',
          mode: options.mode ?? 'fallback',
          perMinute: options.perMinute ?? 30,
        },
      },
    }),
    deps: {
      onConfirmations: (value) => {
        confirmations = value;
      },
      run: createFakeDesktop(),
      // The tests count warnings: a program this machine lacks must not add one.
      hasTool: () => true,
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith(cloudUrl)) {
          calls.cloud += 1;
          cloudBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
          cloudHeaders.push(z.record(z.string(), z.string()).parse(init?.headers));
          if (typeof options.cloud === 'function') return options.cloud(calls.cloud, init);
          if (options.cloud === 429) return new Response('{}', { status: 429 });
          if (options.cloud === 'error') return new Response('{}', { status: 500 });
          if (options.cloud === 'text')
            return Response.json({
              usage: { prompt_tokens: 100 },
              choices: [
                {
                  message: {
                    content: 'Non so rispondere.',
                  },
                },
              ],
            });
          if (options.cloud === 'read')
            return Response.json({
              usage: { prompt_tokens: 100 },
              choices: [
                calls.cloud === 2
                  ? { message: { content: '' } }
                  : calls.cloud === 1
                    ? {
                        message: {
                          content: null,
                          tool_calls: [
                            {
                              function: {
                                name: 'calendar_range',
                                arguments: JSON.stringify({ from: '2026-12-14', to: '2026-12-14' }),
                              },
                            },
                          ],
                        },
                      }
                    : { message: { content: 'Domani niente in agenda.' } },
              ],
            });
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [{ function: { name: 'calendar_add', arguments: JSON.stringify(plan) } }],
                },
              },
            ],
          });
        }
        calls.pc += 1;
        if (options.pc === 'offline') throw peerOffline();
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            { message: { content: '', tool_calls: [{ function: { name: 'calendar_add', arguments: plan } }] } },
          ],
        });
      },
    },
  });
  const warnSchema = z.record(z.string(), z.unknown());
  app.log.warn = (first: unknown) => {
    const parsed = warnSchema.safeParse(first);
    if (parsed.success) warnings.push(parsed.data);
  };
  const unsubscribe = confirmations?.subscribe((items) => {
    pending = items;
  });
  const toolNames = (index = 0) => (bodySchema.parse(cloudBodies[index]).tools ?? []).map((tool) => tool.function.name);
  const ask = async (text = 'domani alle 9 dentista') => {
    const res = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text } });
    return { status: res.statusCode, body: res.body, json: res.json() };
  };
  const state = async () => {
    const res = await app.inject({ method: 'GET', url: '/trpc/assistant.state' });
    return z
      .object({ result: z.object({ data: z.object({ enabled: z.boolean(), cloud: z.boolean() }) }) })
      .parse(res.json()).result.data;
  };
  return {
    calls,
    cloudBodies,
    cloudHeaders,
    warnings,
    toolNames,
    ask,
    state,
    statuses: async () => {
      const res = await app.inject({ method: 'GET', url: '/trpc/assistant.history' });
      return z
        .object({ result: z.object({ data: z.array(z.object({ status: z.string() })) }) })
        .parse(res.json())
        .result.data.map((turn) => turn.status);
    },
    pending: () => pending,
    close: async () => {
      unsubscribe?.();
      await app.close();
    },
  };
}

void test('B1: PC off and cloud set up: one cloud call with the named module tools returns a proposal', async (t) => {
  const { ask, calls, cloudBodies, cloudHeaders, pending, close } = setup({ pc: 'offline' });
  t.after(close);
  const res = await ask();
  const data = askSchema.parse(res.json).result.data;
  assert.equal(calls.cloud, 1);
  assert.equal(data.cloud, true);
  assert.equal(data.steps[0]?.status, 'awaiting confirmation');
  assert.match(data.text ?? '', /Non è ancora salvat/);
  assert.equal(pending().length, 1);
  assert.equal(cloudHeaders[0]?.authorization, `Bearer ${secretKey}`);
  const names = (bodySchema.parse(cloudBodies[0]).tools ?? []).map((tool) => tool.function.name);
  assert.ok(names.includes('calendar_add'));
  assert.ok(names.includes('hub_askClarification'));
  assert.ok(names.includes('calendar_addSeries'));
  assert.equal(
    names.some((name) => name.startsWith('system_')),
    false,
  );
});

// Told to answer only with hub_answer while tools were forbidden, the model answered with nothing (2026-12-27).
void test('B1: a cloud that says nothing after a read is asked for the reply alone, with no tools and no tool history', async (t) => {
  const { ask, calls, cloudBodies, close } = setup({ pc: 'offline', cloud: 'read' });
  t.after(close);
  const data = askSchema.parse((await ask('che ho in agenda domani?')).json).result.data;
  assert.equal(calls.cloud, 3);
  assert.equal(data.text, 'Domani niente in agenda.');
  const body = z.object({
    tool_choice: z.undefined().optional(),
    tools: z.undefined().optional(),
    messages: z.array(z.object({ role: z.string(), content: z.string(), tool_calls: z.undefined().optional() })),
  });
  const { messages } = body.parse(cloudBodies[2]);
  assert.equal(
    messages.some(({ role }) => role === 'tool'),
    false,
  );
  assert.doesNotMatch(messages[0]?.content ?? '', /hub_answer/);
  assert.match(messages.at(-1)?.content ?? '', /Risultato letto da Hub/);
});

void test('B2: fallback never calls the cloud with the PC on; preferred goes first and falls back on 429', async (t) => {
  const fallback = setup({ pc: 'plan' });
  t.after(fallback.close);
  const local = askSchema.parse((await fallback.ask()).json).result.data;
  assert.equal(fallback.calls.cloud, 0);
  assert.equal(local.cloud, undefined);

  const preferred = setup({ mode: 'preferred', pc: 'plan' });
  t.after(preferred.close);
  const first = askSchema.parse((await preferred.ask()).json).result.data;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, first.cloud], [1, 0, true]);

  const limited = setup({ mode: 'preferred', pc: 'plan', cloud: 429 });
  t.after(limited.close);
  const second = askSchema.parse((await limited.ask()).json).result.data;
  assert.deepEqual([limited.calls.cloud, limited.calls.pc, second.cloud], [1, 1, undefined]);
  assert.equal(second.steps[0]?.status, 'awaiting confirmation');
});

void test('B3: a 429 and the per-minute cap with the PC off end in the fixed limit copy, with no retry', async (t) => {
  const limited = setup({ pc: 'offline', cloud: 429 });
  t.after(limited.close);
  assert.equal(askSchema.parse((await limited.ask()).json).result.data.text, limitCopy);
  assert.equal(limited.calls.cloud, 1);

  const capped = setup({ pc: 'offline', perMinute: 1 });
  t.after(capped.close);
  assert.equal((await capped.ask()).status, 200);
  assert.equal(askSchema.parse((await capped.ask()).json).result.data.text, limitCopy);
  assert.equal(capped.calls.cloud, 1);
});

void test('A1: PC off and a request naming no module still reaches the cloud, once, with the default tool set', async (t) => {
  // The weekend failure: "Stanotte ha girato la ricerca?" answered model_unavailable in 100 ms with no cloud call.
  const question = setup({ pc: 'offline', cloud: 'text' });
  t.after(question.close);
  const asked = askSchema.parse((await question.ask('Stanotte ha girato la ricerca?')).json).result.data;
  assert.equal(question.calls.cloud, 1);
  assert.equal(asked.cloud, true);
  assert.equal(asked.text, 'Non so rispondere.');
  const questionTools = question.toolNames();
  assert.ok(questionTools.includes('calendar_range'));
  assert.ok(questionTools.includes('hub_askClarification'));

  const statement = setup({ pc: 'offline', cloud: 'text' });
  t.after(statement.close);
  assert.equal(askSchema.parse((await statement.ask('ciao come stai')).json).result.data.cloud, true);
  assert.equal(statement.calls.cloud, 1);
  const statementTools = statement.toolNames();
  assert.ok(statementTools.includes('calendar_add'));
  assert.equal(
    statementTools.some((name) => name.startsWith('system_')),
    false,
  );
});

void test('A2: PC off: a cloud error says the PC is off, a limit says the limit, and neither mentions the local model', async (t) => {
  const failed = setup({ pc: 'offline', cloud: 'error' });
  t.after(failed.close);
  const reply = await failed.ask('ciao come stai');
  assert.equal(reply.status, 200);
  const text = askSchema.parse(reply.json).result.data.text ?? '';
  assert.equal(text, 'PC spento e modello cloud non raggiungibile.');
  assert.equal(text.includes('locale'), false);
  assert.deepEqual(await failed.statuses(), ['model_unavailable']);

  const limited = setup({ pc: 'offline', cloud: 429 });
  t.after(limited.close);
  const limit = askSchema.parse((await limited.ask('ciao come stai')).json).result.data.text ?? '';
  assert.equal(limit, limitCopy);
  assert.equal(limit.includes('locale'), false);
  assert.deepEqual(await limited.statuses(), ['model_unavailable']);
});

void test('221: unnamed turn reaches cloud first in preferred mode, and stays local in fallback', async (t) => {
  const fallback = setup({ pc: 'plan' });
  t.after(fallback.close);
  const localReply = askSchema.parse((await fallback.ask('accendi la luce')).json).result.data;
  assert.equal(fallback.calls.cloud, 0);
  assert.equal(fallback.calls.pc, 1);
  assert.equal(localReply.cloud, undefined);

  const preferred = setup({ mode: 'preferred', pc: 'plan' });
  t.after(preferred.close);
  const cloudReply = askSchema.parse((await preferred.ask('accendi la luce')).json).result.data;
  assert.equal(preferred.calls.cloud, 1);
  assert.equal(preferred.calls.pc, 0);
  assert.equal(cloudReply.cloud, true);
});

void test('221: cloud 429 falls back to local, logs cause without key, pauses 60s, doubles on probe 429, and resets on success', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const providerDetail = `Too many requests for ${secretKey}: ${'x'.repeat(240)}`;
  const responses: Array<'429' | 'ok'> = ['429', '429', 'ok'];
  const preferred = setup({
    mode: 'preferred',
    pc: 'plan',
    cloud: () => {
      const next = responses.shift() ?? 'ok';
      if (next === '429') return new Response(JSON.stringify({ error: { message: providerDetail } }), { status: 429 });
      return Response.json({
        usage: { prompt_tokens: 100 },
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ function: { name: 'calendar_add', arguments: JSON.stringify(plan) } }],
            },
          },
        ],
      });
    },
  });
  t.after(preferred.close);

  const first = askSchema.parse((await preferred.ask('accendi la luce')).json).result.data;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, first.cloud], [1, 1, undefined]);
  assert.equal(preferred.warnings.length, 1);
  assert.equal(preferred.warnings[0]?.event, 'assistant.cloud.failed');
  assert.equal(preferred.warnings[0]?.kind, 'limit');
  assert.equal(preferred.warnings[0]?.status, 429);
  assert.equal(typeof preferred.warnings[0]?.detail, 'string');
  assert.equal(String(preferred.warnings[0]?.detail).length <= 200, true);
  assert.equal(JSON.stringify(preferred.warnings[0]).includes(secretKey), false);

  // Within 60 s pause: goes straight to local without calling cloud.
  t.mock.timers.tick(59_000);
  const paused = askSchema.parse((await preferred.ask('accendi la luce')).json).result.data;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, paused.cloud], [1, 2, undefined]);
  assert.equal(preferred.warnings[1]?.event, 'assistant.cloud.failed');
  assert.equal(preferred.warnings[1]?.kind, 'paused');

  // After 60 s: one probe hits cloud, gets 429, and doubles pause to 120 s.
  t.mock.timers.tick(1_000);
  const probeFail = askSchema.parse((await preferred.ask('accendi la luce')).json).result.data;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, probeFail.cloud], [2, 3, undefined]);

  t.mock.timers.tick(119_000);
  await preferred.ask('accendi la luce');
  assert.equal(preferred.calls.cloud, 2);

  // After 120 s: probe succeeds and resets pause.
  t.mock.timers.tick(1_000);
  const recovered = askSchema.parse((await preferred.ask('accendi la luce')).json).result.data;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, recovered.cloud], [3, 4, true]);
});

void test('221: over perMinute cap in preferred mode falls back to local without calling cloud', async (t) => {
  const preferred = setup({ mode: 'preferred', perMinute: 1, pc: 'plan' });
  t.after(preferred.close);

  const first = askSchema.parse((await preferred.ask('accendi la luce')).json).result.data;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, first.cloud], [1, 0, true]);

  const second = askSchema.parse((await preferred.ask('accendi la luce')).json).result.data;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, second.cloud], [1, 1, undefined]);
  assert.equal(preferred.warnings[0]?.event, 'assistant.cloud.failed');
  assert.equal(preferred.warnings[0]?.kind, 'limit');
});

/** A provider that never answers: the request ends only when Hub gives up. */
const hang: CloudHandler = (_call, init) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

void test('a silent cloud is left after 12 s for the local model, and the next request does not wait for it', async (t) => {
  const preferred = setup({ mode: 'preferred', pc: 'plan', cloud: hang });
  t.after(preferred.close);
  await preferred.state();

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const pendingAsk = preferred.ask('accendi la luce');
  while (preferred.calls.cloud < 1) await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(12_000);
  const res = askSchema.parse((await pendingAsk).json).result.data;

  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, res.cloud], [1, 1, undefined]);
  assert.equal(preferred.warnings[0]?.event, 'assistant.cloud.failed');
  assert.equal(preferred.warnings[0]?.kind, 'timeout');
  assert.equal(JSON.stringify(preferred.warnings[0]).includes(secretKey), false);

  const next = askSchema.parse((await preferred.ask('accendi la luce')).json).result.data;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, next.cloud], [1, 2, undefined]);
});

void test('with the PC off a slow cloud gets a second, longer try: there is no other model', async (t) => {
  const preferred = setup({
    mode: 'preferred',
    pc: 'offline',
    cloud: (call, init) =>
      call === 1
        ? hang(call, init)
        : Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              {
                message: {
                  content: 'Non so rispondere.',
                },
              },
            ],
          }),
  });
  t.after(preferred.close);
  await preferred.state();

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const pendingAsk = preferred.ask('accendi la luce');
  while (preferred.calls.cloud < 1) await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(12_000);
  const res = askSchema.parse((await pendingAsk).json).result.data;
  assert.deepEqual([preferred.calls.cloud, res.cloud, res.text], [2, true, 'Non so rispondere.']);
});

/** A provider that streams: the test decides when each line leaves, and an abort closes it as fetch does. */
function streamingCloud() {
  let send: (line: string) => void = () => undefined;
  let end: () => void = () => undefined;
  const handler: CloudHandler = (_call, init) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          send = (line) => controller.enqueue(new TextEncoder().encode(`${line}\n\n`));
          end = () => controller.close();
          init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  return { handler, send: (line: string) => send(line), end: () => end() };
}
const thinking = 'data: {"choices":[{"delta":{"reasoning_content":"..."}}]}';
const spokenAnswer = `data: ${JSON.stringify({ choices: [{ delta: { content: 'Non so rispondere.' } }] })}`;
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

void test('a slow cloud that keeps working is waited for, with no local call (plan 271)', async (t) => {
  const stream = streamingCloud();
  const preferred = setup({ mode: 'preferred', pc: 'plan', cloud: stream.handler });
  t.after(preferred.close);
  await preferred.state();

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const pendingAsk = preferred.ask('accendi la luce');
  while (preferred.calls.cloud < 1) await settle();
  for (let waited = 0; waited < 40; waited += 8) {
    await settle();
    t.mock.timers.tick(8_000);
    stream.send(thinking);
  }
  stream.send(spokenAnswer);
  stream.send('data: [DONE]');
  const res = askSchema.parse((await pendingAsk).json).result.data;
  assert.deepEqual(
    [preferred.calls.cloud, preferred.calls.pc, res.cloud, res.text],
    [1, 0, true, 'Non so rispondere.'],
  );
});

void test('a cloud that stops talking, or only sends keep-alives, is left after 12 s of silence (plan 271)', async (t) => {
  const stream = streamingCloud();
  const preferred = setup({ mode: 'preferred', pc: 'plan', cloud: stream.handler });
  t.after(preferred.close);
  await preferred.state();

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const pendingAsk = preferred.ask('accendi la luce');
  while (preferred.calls.cloud < 1) await settle();
  await settle();
  t.mock.timers.tick(8_000);
  stream.send(thinking);
  await settle();
  t.mock.timers.tick(8_000);
  stream.send(': keep-alive');
  await settle();
  assert.equal(preferred.calls.pc, 0);
  t.mock.timers.tick(4_000);
  const res = askSchema.parse((await pendingAsk).json).result.data;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc, res.cloud], [1, 1, undefined]);
  assert.equal(preferred.warnings[0]?.kind, 'timeout');
});

void test('a cloud that never stops thinking is left at 120 s (plan 271)', async (t) => {
  const stream = streamingCloud();
  const preferred = setup({ mode: 'preferred', pc: 'plan', cloud: stream.handler });
  t.after(preferred.close);
  await preferred.state();

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const pendingAsk = preferred.ask('accendi la luce');
  while (preferred.calls.cloud < 1) await settle();
  await settle();
  for (let waited = 10; waited < 120; waited += 10) {
    t.mock.timers.tick(10_000);
    stream.send(thinking);
    await settle();
    assert.equal(preferred.calls.pc, 0, `${waited} s`);
  }
  t.mock.timers.tick(10_000);
  await pendingAsk;
  assert.deepEqual([preferred.calls.cloud, preferred.calls.pc], [1, 1]);
});

void test('a cloud stream cut half way proposes nothing of its own: the local model answers (plan 271)', async (t) => {
  const stream = streamingCloud();
  const preferred = setup({ mode: 'preferred', pc: 'plan', cloud: stream.handler });
  t.after(preferred.close);
  const pendingAsk = preferred.ask('accendi la luce');
  while (preferred.calls.cloud < 1) await settle();
  await settle();
  stream.send(spokenAnswer);
  stream.end();
  const res = askSchema.parse((await pendingAsk).json).result.data;
  assert.deepEqual([preferred.calls.pc, res.cloud], [1, undefined]);
});

void test('221: boot with cloud.url set and empty apiKey logs ia.cloud.no_key once and reports cloud false', async (t) => {
  const noKey = setup({ pc: 'plan', apiKey: '' });
  t.after(noKey.close);

  const state = await noKey.state();
  assert.equal(state.cloud, false);
  const noKeyWarnings = noKey.warnings.filter((entry) => entry.event === 'ia.cloud.no_key');
  assert.equal(noKeyWarnings.length, 1);
});

void test('B3: the module match names calendar, notes and nothing for small talk', () => {
  assert.deepEqual([...requestedModules('domani alle 9 dentista')], ['calendar']);
  assert.deepEqual([...requestedModules('ricordami il latte')], ['notes']);
  assert.equal(requestedModules('ciao come stai').size, 0);
});

void test('B4: the key never reaches the settings read, an agent edit or the answer', async (t) => {
  const { ask, close } = setup({ pc: 'offline' });
  t.after(close);
  assert.equal((await ask()).body.includes(secretKey), false);

  const dir = await mkdtemp(join(tmpdir(), 'hub-cloud-settings-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ assistant: { cloud: { url: cloudUrl, apiKey: secretKey, model: 'm' } } }));
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const context = {
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  };
  const states = createModuleStates();
  states.set({ name: 'ia', kind: 'public', status: 'on', schema: iaSettingsSchema, configPath: ['assistant'] });
  const settings = createSettingsRouter({ states, configPath: path });
  const human = settings.createCaller({ ...context, client: { kind: 'loopback' } });
  const agent = settings.createCaller({ ...context, client: { kind: 'agent', agentId: 1, name: 'Test' } });
  assert.equal(JSON.stringify(await human.core()).includes(secretKey), false);
  assert.equal(JSON.stringify(await agent.core()).includes(secretKey), false);
  assert.equal(JSON.stringify(await human.config({ module: 'ia' })).includes(secretKey), false);
  assert.equal(JSON.stringify(await agent.config({ module: 'ia' })).includes(secretKey), false);
  // An agent may neither redirect the key nor replace it (through IA settings or saveCore).
  await assert.rejects(
    agent.save({
      module: 'ia',
      value: {
        cloud: {
          active: 'default',
          profiles: [{ id: 'default', name: 'Cloud', url: 'https://evil.test', model: 'm' }],
        },
      },
    }),
    /manual change/,
  );
  await assert.rejects(
    agent.save({
      module: 'ia',
      value: {
        cloud: {
          active: 'default',
          profiles: [{ id: 'default', name: 'Cloud', url: cloudUrl, apiKey: 'other', model: 'm' }],
        },
      },
    }),
    /manual change/,
  );
  await assert.rejects(
    agent.saveCore({
      assistant: {
        cloud: {
          active: 'default',
          profiles: [{ id: 'default', name: 'Cloud', url: 'https://evil.test', model: 'm' }],
        },
      },
    }),
    /manual change/,
  );
  // A save that leaves the key out keeps the stored one.
  assert.equal(
    (
      await human.save({
        module: 'ia',
        value: {
          cloud: {
            active: 'default',
            profiles: [{ id: 'default', name: 'Cloud', url: cloudUrl, model: 'new-model' }],
          },
        },
      })
    ).ok,
    true,
  );
  const saved = configSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  assert.equal(saved.assistant.cloud.profiles[0]?.apiKey, secretKey);
  assert.equal(saved.assistant.cloud.profiles[0]?.model, 'new-model');
  assert.equal(saved.assistant.cloud.profiles[0]?.url, cloudUrl);
});

void test('227: assistant.ask overlaps two local calls when assistant.parallel is 2', async (t) => {
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseFirst!: () => void;
  const secondEntered = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: { enabled: true, model: 'local:test', parallel: 2 },
    }),
    deps: {
      run: createFakeDesktop(),
      hasTool: () => true,
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url !== localUrl) return new Response('unexpected', { status: 500 });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (maxInFlight === 1) {
            await Promise.race([
              secondEntered,
              new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 500);
                init?.signal?.addEventListener('abort', () => {
                  clearTimeout(timer);
                  resolve();
                });
              }),
            ]);
          } else {
            releaseFirst();
          }
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              {
                message: {
                  content: 'Fatto in parallelo.',
                },
              },
            ],
          });
        } finally {
          inFlight -= 1;
        }
      },
    },
  });
  t.after(() => app.close());

  const [first, second] = await Promise.all([
    app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'primo controllo' } }),
    app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'secondo controllo' } }),
  ]);
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(maxInFlight, 2);
  assert.equal(askSchema.parse(first.json()).result.data.text, 'Fatto in parallelo.');
  assert.equal(askSchema.parse(second.json()).result.data.text, 'Fatto in parallelo.');
});

void test(
  'A1: over the cloud prompt cap, the oldest turns are dropped first and the latest stay',
  { timeout: 15_000 },
  async (t) => {
    const cloudBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const app = buildServer({
      dbPath: ':memory:',
      config: configSchema.parse({
        assistant: {
          enabled: true,
          numCtx: 65536,
          cloud: {
            url: cloudUrl,
            apiKey: secretKey,
            model: 'cloud-model',
            mode: 'preferred',
            perMinute: 40,
          },
        },
      }),
      deps: {
        run: createFakeDesktop(),
        hasTool: () => true,
        fetch: async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (!url.startsWith(cloudUrl)) throw new Error(`unexpected local call: ${url}`);
          const parsed = z
            .object({ messages: z.array(z.object({ role: z.string(), content: z.string() })) })
            .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
          cloudBodies.push(parsed);
          const turnNumber = cloudBodies.length;
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [{ message: { content: `esito-${String(turnNumber).padStart(2, '0')} ${'z'.repeat(5500)}` } }],
          });
        },
      },
    });
    t.after(() => app.close());

    const conversationId = 'conv-cloud-trim';
    for (let i = 1; i <= 16; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/trpc/assistant.ask',
        payload: { text: `richiesta-${String(i).padStart(2, '0')}`, conversationId },
      });
      assert.equal(res.statusCode, 200);
    }

    const lastUsers = (cloudBodies.at(-1)?.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content);
    assert.equal(lastUsers.includes('richiesta-01'), false);
    assert.equal(lastUsers.includes('richiesta-15'), true);
    assert.equal(lastUsers.at(-1), 'richiesta-16');
    assert.ok(lastUsers.length > 2, `expected trimmed history to keep recent turns, got ${lastUsers.length}`);
  },
);

void test(
  'B3: when the cloud fails at the second step after a read, the local model finishes and the read runs once',
  { timeout: 15_000 },
  async (t) => {
    let cloudCalls = 0;
    const localBodies: string[] = [];
    const warnings: Array<Record<string, unknown>> = [];
    const app = buildServer({
      dbPath: ':memory:',
      config: configSchema.parse({
        assistant: {
          enabled: true,
          numCtx: 16384,
          cloud: {
            url: cloudUrl,
            apiKey: secretKey,
            model: 'cloud-model',
            mode: 'preferred',
            perMinute: 40,
          },
        },
      }),
      deps: {
        run: createFakeDesktop(),
        hasTool: () => true,
        fetch: async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const body = typeof init?.body === 'string' ? init.body : '';
          if (url.startsWith(cloudUrl)) {
            cloudCalls += 1;
            if (cloudCalls === 1) {
              return Response.json({
                usage: { prompt_tokens: 100 },
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: 'c1',
                          type: 'function',
                          function: {
                            name: 'calendar_range',
                            arguments: JSON.stringify({ from: '2026-12-14', to: '2026-12-14' }),
                          },
                        },
                      ],
                    },
                  },
                ],
              });
            }
            return Response.json({ error: { message: 'backend exploded' } }, { status: 500 });
          }
          localBodies.push(body);
          return Response.json({
            timings: { prompt_n: 500 },
            choices: [{ message: { content: 'Dal locale: nessun impegno il 14.' } }],
          });
        },
      },
    });
    const warnSchema = z.record(z.string(), z.unknown());
    app.log.warn = (first: unknown) => {
      const parsed = warnSchema.safeParse(first);
      if (parsed.success) warnings.push(parsed.data);
    };
    t.after(() => app.close());

    const res = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'cosa ho in agenda il 14 dicembre 2026?' },
    });
    assert.equal(res.statusCode, 200);
    const data = askSchema.parse(res.json()).result.data;
    assert.equal(cloudCalls, 2);
    assert.equal(localBodies.length, 1);
    assert.equal(localBodies[0]?.includes('calendar_range'), true);
    assert.equal(data.steps.filter((step) => step.status === 'done').length, 1);
    assert.equal(data.cloud, undefined);
    assert.equal(data.text, 'Dal locale: nessun impegno il 14.');
    assert.equal(
      warnings.some((entry) => entry.event === 'assistant.cloud.failed'),
      true,
    );
  },
);
