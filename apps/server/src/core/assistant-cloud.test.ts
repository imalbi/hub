import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { openDb } from '../db/index.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { requestedModules } from './assistant-guard.ts';
import { createDeviceSockets } from './auth.ts';
import { configSchema, emptyConfig } from './config.ts';
import type { createConfirmations } from './confirmations.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { createModuleStates } from './module-states.ts';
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

type Cloud = 'plan' | 'read' | 'text' | 'error' | 429;

function setup(options: { mode?: 'fallback' | 'preferred'; dailyCap?: number; pc: 'offline' | 'plan'; cloud?: Cloud }) {
  const calls = { pc: 0, cloud: 0 };
  const cloudBodies: unknown[] = [];
  const cloudHeaders: Array<Record<string, string>> = [];
  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  let pending: unknown[] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: {
        enabled: true,
        cloud: {
          url: cloudUrl,
          apiKey: secretKey,
          model: 'cloud-model',
          mode: options.mode ?? 'fallback',
          dailyCap: options.dailyCap ?? 200,
        },
      },
    }),
    deps: {
      onConfirmations: (value) => {
        confirmations = value;
      },
      run: createFakeDesktop(),
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith(cloudUrl)) {
          calls.cloud += 1;
          cloudBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
          cloudHeaders.push(z.record(z.string(), z.string()).parse(init?.headers));
          if (options.cloud === 429) return new Response('{}', { status: 429 });
          if (options.cloud === 'error') return new Response('{}', { status: 500 });
          if (options.cloud === 'text')
            return Response.json({
              usage: { prompt_tokens: 100 },
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        function: {
                          name: 'hub_answer',
                          arguments: JSON.stringify({ text: 'Non so rispondere.' }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
          if (options.cloud === 'read')
            return Response.json({
              usage: { prompt_tokens: 100 },
              choices: [
                calls.cloud === 1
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
        if (options.pc === 'offline')
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Peer node offline' });
        return Response.json({
          prompt_eval_count: 100,
          message: { content: '', tool_calls: [{ function: { name: 'calendar_add', arguments: plan } }] },
        });
      },
    },
  });
  const unsubscribe = confirmations?.subscribe((items) => {
    pending = items;
  });
  const toolNames = (index = 0) => (bodySchema.parse(cloudBodies[index]).tools ?? []).map((tool) => tool.function.name);
  const ask = async (text = 'domani alle 9 dentista') => {
    const res = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text } });
    return { status: res.statusCode, body: res.body, json: res.json() };
  };
  return {
    calls,
    cloudBodies,
    cloudHeaders,
    toolNames,
    ask,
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
  assert.ok(names.includes('hub_answer'));
  assert.ok(
    names.every((name) => name === 'hub_askClarification' || name === 'hub_answer' || name.startsWith('calendar_')),
  );
});

void test('B1: the cloud second pass after a read lists the tools with tool_choice none, so Groq answers instead of refusing', async (t) => {
  const { ask, calls, cloudBodies, close } = setup({ pc: 'offline', cloud: 'read' });
  t.after(close);
  const data = askSchema.parse((await ask('che ho in agenda domani?')).json).result.data;
  assert.equal(calls.cloud, 2);
  assert.equal(data.text, 'Domani niente in agenda.');
  const second = z
    .object({ tool_choice: z.literal('none'), tools: z.array(z.unknown()).min(1) })
    .safeParse(cloudBodies[1]);
  assert.ok(second.success);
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

void test('B3: a 429 and the daily cap with the PC off end in the fixed limit copy, with no retry', async (t) => {
  const limited = setup({ pc: 'offline', cloud: 429 });
  t.after(limited.close);
  assert.equal(askSchema.parse((await limited.ask()).json).result.data.text, limitCopy);
  assert.equal(limited.calls.cloud, 1);

  const capped = setup({ pc: 'offline', dailyCap: 1 });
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

void test('A3: PC online and no module named: no cloud call, in fallback and in preferred mode', async (t) => {
  const fallback = setup({ pc: 'plan' });
  t.after(fallback.close);
  await fallback.ask('ciao come stai');
  assert.equal(fallback.calls.cloud, 0);

  const preferred = setup({ mode: 'preferred', pc: 'plan' });
  t.after(preferred.close);
  await preferred.ask('ciao come stai');
  assert.equal(preferred.calls.cloud, 0);
  assert.equal(preferred.calls.pc, 1);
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
  const settings = createSettingsRouter({ states: createModuleStates(), configPath: path });
  const human = settings.createCaller({ ...context, client: { kind: 'loopback' } });
  const agent = settings.createCaller({ ...context, client: { kind: 'agent', agentId: 1, name: 'Test' } });
  assert.equal(JSON.stringify(await human.core()).includes(secretKey), false);
  assert.equal(JSON.stringify(await agent.core()).includes(secretKey), false);
  // An agent may neither redirect the key nor replace it.
  await assert.rejects(agent.saveCore({ assistant: { cloud: { url: 'https://evil.test' } } }), /manual change/);
  await assert.rejects(agent.saveCore({ assistant: { cloud: { apiKey: 'other' } } }), /manual change/);
  // A save that leaves the key out keeps the stored one.
  assert.equal((await human.saveCore({ assistant: { cloud: { model: 'new-model' } } })).ok, true);
  const saved = z
    .object({ assistant: z.object({ cloud: z.object({ url: z.string(), apiKey: z.string(), model: z.string() }) }) })
    .parse(JSON.parse(await readFile(path, 'utf8')));
  assert.deepEqual(saved.assistant.cloud, { url: cloudUrl, apiKey: secretKey, model: 'new-model' });
});
