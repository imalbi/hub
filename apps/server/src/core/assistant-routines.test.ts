import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { configSchema } from './config.ts';
import { openDb } from '../db/index.ts';
import { createDeviceSockets } from './auth.ts';
import { createAssistantRouter } from './assistant.ts';
import { testLlm } from '../testing/llm.ts';
import { createAssistantHistory } from './assistant-history.ts';
import { createConfirmations } from './confirmations.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { protectedProcedure, router } from './trpc.ts';

process.env.NODE_ENV = 'test';

void test('assistant validates the entire routine before its first side effect', async () => {
  const commands: string[][] = [];
  const desktop = createFakeDesktop();
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: async (bin, args, options) => {
        commands.push([bin, ...args]);
        return desktop(bin, args, options);
      },
      fetch: async () =>
        Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                tool_calls: [
                  { function: { name: 'audio_toggleMicMute', arguments: {} } },
                  { function: { name: 'audio_setVolume', arguments: { value: 300 } } },
                ],
              },
            },
          ],
        }),
    },
  });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'microfono e volume' },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().result.data.steps, []);
    assert.equal(typeof res.json().result.data.clarification, 'string');
    assert.equal(commands.filter((call) => call[0] === 'wpctl' && call[1]?.startsWith('set-')).length, 0);
  } finally {
    await app.close();
  }
});

void test('invalid, unknown, forbidden and invented arguments cancel the whole plan', async (t) => {
  for (const invalid of [
    { name: 'unknown_action', arguments: {} },
    { name: 'settings_save', arguments: {} },
    { name: 'audio_setVolume', arguments: { value: 300 } },
    { name: 'audio_setVolume', arguments: { value: 0.2, invented: true } },
    { name: 'audio_toggleMicMute', arguments: { invented: true } },
  ]) {
    await t.test(invalid.name + JSON.stringify(invalid.arguments), async () => {
      let effects = 0;
      const desktop = createFakeDesktop();
      const app = buildServer({
        dbPath: ':memory:',
        config: configSchema.parse({ assistant: { enabled: true } }),
        deps: {
          run: async (bin, args, options) => {
            if (args[0]?.startsWith('set-')) effects++;
            return desktop(bin, args, options);
          },
          fetch: async () =>
            Response.json({
              usage: { prompt_tokens: 100 },
              choices: [
                {
                  message: {
                    tool_calls: [{ function: { name: 'audio_toggleMicMute', arguments: {} } }, { function: invalid }],
                  },
                },
              ],
            }),
        },
      });
      try {
        const res = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'due azioni' } });
        assert.deepEqual(res.json().result.data.steps, []);
        assert.equal(typeof res.json().result.data.clarification, 'string');
        assert.equal(effects, 0);
      } finally {
        await app.close();
      }
    });
  }
});

void test('a clarification executes nothing, keeps the original request, and permits only one reply', async () => {
  let turns = 0;
  const commands: string[][] = [];
  const desktop = createFakeDesktop();
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: async (bin, args, options) => {
        commands.push([bin, ...args]);
        return desktop(bin, args, options);
      },
      fetch: async (_url, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        turns++;
        if (turns === 2) {
          assert.deepEqual(body.messages.slice(1), [
            { role: 'user', content: 'prepara audio' },
            { role: 'assistant', content: 'Quale volume?' },
            { role: 'user', content: '20' },
          ]);
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              {
                message: {
                  tool_calls: [
                    { function: { name: 'audio_setVolume', arguments: { value: 0.2 } } },
                    { function: { name: 'audio_toggleMicMute', arguments: {} } },
                  ],
                },
              },
            ],
          });
        }
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                tool_calls: [{ function: { name: 'hub_askClarification', arguments: { question: 'Quale volume?' } } }],
              },
            },
          ],
        });
      },
    },
  });
  const ask = (clarification?: { question: string; reply: string }) =>
    app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'prepara audio', clarification } });
  try {
    const initial = (await ask()).json().result.data;
    assert.equal(initial.clarification, 'Quale volume?');
    assert.deepEqual(commands, []);
    const result = (await ask({ question: initial.clarification, reply: '20' })).json().result.data;
    assert.deepEqual(
      result.steps.map((step: { status: string }) => step.status),
      ['done', 'done'],
    );
    assert.equal(commands.filter((call) => call[1] === 'set-volume').length, 1);
    assert.equal(commands.filter((call) => call[1] === 'set-mute').length, 1);
    assert.ok(result.steps.every((step: { result: string }) => typeof step.result === 'string'));
    const audit = (await app.inject({ method: 'GET', url: '/trpc/agents.localCalls' })).json().result.data;
    assert.equal(audit.length, 2);
    assert.equal(audit[0].name, 'assistente');
    const last = (await ask({ question: initial.clarification, reply: 'non so' })).json().result.data;
    assert.equal(last.clarification, undefined);
    assert.deepEqual(last.steps, []);
    assert.match(last.text, /Nessuna azione eseguita/);
  } finally {
    await app.close();
  }
});

void test('execution stops on a failure and preserves earlier outcomes', async () => {
  const desktop = createFakeDesktop();
  const commands: string[][] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: async (bin, args, options) => {
        commands.push([bin, ...args]);
        if (args[0] === 'set-volume') throw new Error('fixture failure');
        return desktop(bin, args, options);
      },
      fetch: async () =>
        Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: 'Tutto riuscito!',
                tool_calls: [
                  { function: { name: 'audio_toggleMicMute', arguments: {} } },
                  { function: { name: 'audio_setVolume', arguments: { value: 0.2 } } },
                  { function: { name: 'audio_toggleMicMute', arguments: {} } },
                ],
              },
            },
          ],
        }),
    },
  });
  try {
    const result = (
      await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'audio e spegni il pc' } })
    ).json().result.data;
    assert.deepEqual(
      result.steps.map((step: { status: string }) => step.status),
      ['done', 'failed', 'skipped'],
    );
    assert.equal(commands.filter((call) => call[1] === 'set-mute').length, 1);
    assert.equal(result.text, undefined);
  } finally {
    await app.close();
  }
});

void test('a pending confirmation stops successors and its id identifies only the requested action', async () => {
  const { createConfirmations } = await import('./confirmations.ts');
  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  const commands: string[][] = [];
  const desktop = createFakeDesktop();
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      onConfirmations: (value) => {
        confirmations = value;
      },
      run: async (bin, args, options) => {
        commands.push([bin, ...args]);
        return desktop(bin, args, options);
      },
      fetch: async () =>
        Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                tool_calls: [
                  { function: { name: 'audio_toggleMicMute', arguments: {} } },
                  { function: { name: 'system_powerOff', arguments: { confirmed: true } } },
                  { function: { name: 'audio_toggleMicMute', arguments: {} } },
                ],
              },
            },
          ],
        }),
    },
  });
  assert.ok(confirmations);
  let pending: { id: string }[] = [];
  const unsubscribe = confirmations.subscribe((items) => {
    pending = items;
  });
  try {
    const result = (
      await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'audio e spegni il pc' } })
    ).json().result.data;
    assert.deepEqual(
      result.steps.map((step: { status: string }) => step.status),
      ['done', 'awaiting confirmation', 'skipped'],
    );
    assert.equal(result.steps[1].confirmationId, pending[0]?.id);
    assert.equal(commands.filter((call) => call[1] === 'poweroff').length, 0);
    await confirmations.confirm(result.steps[1].confirmationId, { kind: 'loopback' });
    assert.equal(commands.filter((call) => call[1] === 'poweroff').length, 1);
    assert.equal(commands.filter((call) => call[1] === 'set-mute').length, 1);
  } finally {
    unsubscribe();
    await app.close();
  }
});

void test('three valid actions run in order; cancellation skips successors and bounds actual results', async (t) => {
  for (const scenario of ['success', 'cancel', 'storage failure']) {
    const cancel = scenario === 'cancel';
    await t.test(scenario, async (t) => {
      const db = openDb(':memory:');
      const files = createFiles();
      const jobs = createJobRunner(db, streamSpawn, 2);
      t.after(async () => {
        jobs.close();
        await files.close();
        db.$client.close();
      });
      const controller = new AbortController();
      const order: string[] = [];
      const actions = router({
        first: protectedProcedure.meta({ label: 'Prima', description: 'First fixture action' }).mutation(() => {
          order.push('first');
          if (cancel) controller.abort();
          return 'x'.repeat(5000);
        }),
        second: protectedProcedure.meta({ label: 'Seconda', description: 'Second fixture action' }).mutation(() => {
          order.push('second');
          return { actual: true };
        }),
      });
      const history = createAssistantHistory(db, { warn: () => {} });
      if (scenario === 'storage failure')
        db.$client.exec(
          "CREATE TRIGGER fail_history BEFORE INSERT ON assistant_turns BEGIN SELECT RAISE(FAIL, 'fixture'); END",
        );
      const assistant = createAssistantRouter(
        () => actions,
        createConfirmations(),
        { warn: () => {} },
        history,
        undefined,
        undefined,
        undefined,
        testLlm(async () =>
          Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              {
                message: {
                  content: 'Invented success',
                  tool_calls: ['first', 'second', 'first'].map((name) => ({
                    function: { name, arguments: {} },
                  })),
                },
              },
            ],
          }),
        ),
      );
      const result = await assistant
        .createCaller(
          {
            db,
            files,
            jobs,
            run: createFakeDesktop(),
            config: configSchema.parse({ assistant: { enabled: true } }),
            client: { kind: 'loopback' },
            remoteAddress: '',
            sockets: createDeviceSockets(),
            restart: () => false,
          },
          { signal: controller.signal },
        )
        .ask({ text: 'first second' });
      assert.deepEqual(order, cancel ? ['first'] : ['first', 'second', 'first']);
      const saved = history.list();
      if (scenario === 'storage failure') assert.equal(saved.length, 0);
      else {
        assert.equal(saved[0]?.status, cancel ? 'cancelled' : 'success');
        assert.equal(saved[0]?.actions[0]?.status, 'done');
      }
      assert.deepEqual(
        result.steps.map((step) => step.status),
        cancel ? ['done', 'skipped', 'skipped'] : ['done', 'done', 'done'],
      );
      assert.equal(result.steps[0]?.result?.length, 4002);
      assert.notEqual(result.text, 'Invented success');
      if (!cancel) assert.equal(result.steps[1]?.result, '{"actual":true}');
    });
  }
});

void test('ambiguous calendar and note targets ask before any action, including mixed question/action proposals', async (t) => {
  for (const mixed of [false, true]) {
    await t.test(mixed ? 'question mixed with mutation' : 'same-name calendar targets', async () => {
      let effects = 0;
      const desktop = createFakeDesktop();
      const app = buildServer({
        dbPath: ':memory:',
        config: configSchema.parse({ assistant: { enabled: true } }),
        deps: {
          run: async (bin, args, options) => {
            effects++;
            return desktop(bin, args, options);
          },
          fetch: async () =>
            Response.json({
              usage: { prompt_tokens: 100 },
              choices: [
                {
                  message: {
                    tool_calls: [
                      {
                        function: {
                          name: 'hub_askClarification',
                          arguments: { question: 'Quale dei due eventi Riunione intendi?' },
                        },
                      },
                      ...(mixed ? [{ function: { name: 'audio_toggleMicMute', arguments: {} } }] : []),
                    ],
                  },
                },
              ],
            }),
        },
      });
      try {
        const result = (
          await app.inject({
            method: 'POST',
            url: '/trpc/assistant.ask',
            payload: {
              text: 'sposta Riunione e aggiungi una nota: ci sono due eventi con questo nome',
            },
          })
        ).json().result.data;
        assert.deepEqual(result.steps, []);
        assert.equal(typeof result.clarification, 'string');
        assert.equal(effects, 0);
      } finally {
        await app.close();
      }
    });
  }
});
