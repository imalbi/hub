import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { openDb } from '../db/index.ts';
import { configSchema } from './config.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { createDeviceSockets } from './auth.ts';
import { buildConversationMessages, createAssistantRouter, deniedPrefixes } from './assistant.ts';
import { createAssistantHistory } from './assistant-history.ts';
import { createConfirmations } from './confirmations.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { createLlmGate } from './llm-gate.ts';
import { protectedProcedure, router } from './trpc.ts';

const chatBodySchema = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.string() })),
});

const conversationPayloadSchema = z.object({
  conversationId: z.string(),
  turns: z.array(z.object({ request: z.string().nullable() })),
});

function trpcResult<T>(res: { json(): unknown }, schema: z.ZodType<T>): T {
  return z.object({ result: z.object({ data: schema }) }).parse(res.json()).result.data;
}

process.env.NODE_ENV = 'test';

void test('assistant rejects an oversized plan before executing any offered action', async () => {
  let sent: unknown;
  const fetcher: typeof fetch = async (_url, init) => {
    const requestBody = init?.body;
    assert.equal(typeof requestBody, 'string');
    if (typeof requestBody !== 'string') throw new Error('Expected JSON body');
    sent = JSON.parse(requestBody);
    return Response.json({
      prompt_eval_count: 100,
      message: {
        content: '',
        tool_calls: [
          { function: { name: 'settings_save', arguments: {} } },
          { function: { name: 'audio_setVolume', arguments: { value: 300 } } },
          { function: { name: 'audio_toggleMicMute', arguments: {} } },
          { function: { name: 'audio_toggleMicMute', arguments: {} } },
          { function: { name: 'music_playPause', arguments: {} } },
        ],
      },
    });
  };
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: { run: createFakeDesktop(), fetch: fetcher },
  });
  try {
    const res = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'do things' } });
    assert.equal(res.statusCode, 200);
    const data = res.json().result.data;
    assert.deepEqual(data.steps, []);
    assert.equal(typeof data.clarification, 'string');
    for (const prefix of deniedPrefixes) assert.equal(JSON.stringify(sent).includes(`"name":"${prefix}_`), false);
    const audit = await app.inject({ method: 'GET', url: '/trpc/agents.localCalls' });
    assert.deepEqual(audit.json().result.data, []);
  } finally {
    await app.close();
  }
});

void test('paired devices and agent tokens cannot ask the assistant', async () => {
  let requests = 0;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async () => {
        requests++;
        throw new Error();
      },
    },
  });
  try {
    const created = await app.inject({ method: 'POST', url: '/trpc/pairing.createCode', payload: {} });
    const redeemed = await app.inject({
      method: 'POST',
      url: '/trpc/pairing.redeem',
      remoteAddress: '192.0.2.20',
      payload: { code: created.json().result.data.code, deviceName: 'Phone' },
    });
    const agent = await app.inject({ method: 'POST', url: '/trpc/agents.create', payload: { name: 'Test agent' } });
    const deviceToken = redeemed.json().result.data.token;
    const agentToken = agent.json().result.data.token;
    for (const path of [
      'assistant.warm',
      'assistant.ask',
      'assistant.newConversation',
      'assistant.removeHistory',
      'assistant.clearHistory',
    ] as const) {
      const payload =
        path === 'assistant.ask'
          ? { text: 'metti cuffie' }
          : path === 'assistant.warm' || path === 'assistant.newConversation'
            ? {}
            : { id: 1, confirmed: true };
      const deviceRes = await app.inject({
        method: 'POST',
        url: `/trpc/${path}`,
        remoteAddress: '192.0.2.20',
        headers: { authorization: `Bearer ${deviceToken}` },
        payload,
      });
      assert.equal(deviceRes.statusCode, 403, path);
      assert.equal(deviceRes.json().error.data.code, 'FORBIDDEN', path);

      const agentRes = await app.inject({
        method: 'POST',
        url: `/trpc/${path}`,
        remoteAddress: '192.0.2.20',
        headers: { authorization: `Bearer ${agentToken}` },
        payload,
      });
      assert.equal(agentRes.statusCode, 401, path);
      assert.equal(agentRes.json().error.data.code, 'UNAUTHORIZED', path);
    }
    for (const queryPath of ['assistant.history', 'assistant.conversation'] as const) {
      const denied = await app.inject({
        method: 'GET',
        url: `/trpc/${queryPath}`,
        remoteAddress: '192.0.2.20',
        headers: { authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(denied.statusCode, 403, queryPath);
      const agentQuery = await app.inject({
        method: 'GET',
        url: `/trpc/${queryPath}`,
        remoteAddress: '192.0.2.20',
        headers: { authorization: `Bearer ${agentToken}` },
      });
      assert.equal(agentQuery.statusCode, 401, queryPath);
    }
    const tools = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    assert.equal(tools.statusCode, 200);
    assert.equal(tools.body.includes('assistant.history'), false);
    assert.equal(tools.body.includes('assistant.conversation'), false);
    assert.equal(tools.body.includes('assistant.newConversation'), false);
    assert.equal(tools.body.includes('assistant.removeHistory'), false);
    assert.equal(tools.body.includes('assistant.clearHistory'), false);
    assert.equal(requests, 0);
  } finally {
    await app.close();
  }
});

void test('disabled assistant does not call the provider', async () => {
  let called = false;
  const app = buildServer({
    dbPath: ':memory:',
    deps: {
      run: createFakeDesktop(),
      fetch: async () => {
        called = true;
        throw new Error();
      },
    },
  });
  try {
    const res = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'hello world' } });
    assert.equal(res.statusCode, 412);
    assert.equal(called, false);
  } finally {
    await app.close();
  }
});

void test('a selected audio output runs once and a nearly full context runs nothing', async () => {
  let count = 100;
  const calls: string[][] = [];
  const desktop = createFakeDesktop();
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: { enabled: true },
      audio: { outputs: [{ label: 'Cuffie', match: 'USB Headset' }] },
    }),
    deps: {
      run: async (bin, args, options) => {
        calls.push([bin, ...args]);
        return desktop(bin, args, options);
      },
      fetch: async () =>
        Response.json({
          prompt_eval_count: count,
          message: {
            content: '',
            tool_calls: [{ function: { name: 'audio_setOutput', arguments: { label: 'Cuffie' } } }],
          },
        }),
    },
  });
  try {
    const ask = () => app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'metti cuffie' } });
    const first = await ask();
    assert.equal(first.json().result.data.steps[0].status, 'done');
    assert.equal(calls.filter((call) => call[0] === 'wpctl' && call[1] === 'set-default').length, 1);
    count = 16384 - 100;
    const before = calls.length;
    const second = await ask();
    assert.equal(second.json().result.data.text, 'Troppe azioni per il modello: alza il contesto in Impostazioni');
    assert.equal(calls.length, before);
  } finally {
    await app.close();
  }
});

void test('model confirmation cannot power off until the human confirms', async () => {
  const commands: string[][] = [];
  const desktop = createFakeDesktop();
  const { createConfirmations } = await import('./confirmations.ts');
  let confirmations: ReturnType<typeof createConfirmations> | undefined;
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
          prompt_eval_count: 100,
          message: {
            content: '',
            tool_calls: [{ function: { name: 'system_powerOff', arguments: { confirmed: true } } }],
          },
        }),
    },
  });
  let pending: { id: string; input: unknown }[] = [];
  assert.ok(confirmations);
  const unsubscribe = confirmations.subscribe((items) => {
    pending = items;
  });
  try {
    const res = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'spegni pc' } });
    assert.equal(res.json().result.data.steps[0].status, 'awaiting confirmation');
    assert.deepEqual(pending[0]?.input, {});
    assert.equal(
      commands.some((call) => call[1] === 'poweroff'),
      false,
    );
    assert.ok(pending[0]);
    await confirmations.confirm(pending[0].id, { kind: 'loopback' });
    assert.equal(commands.filter((call) => call[1] === 'poweroff').length, 1);
  } finally {
    unsubscribe();
    await app.close();
  }
});

void test('warm loads the model with the same context and keep-alive as ask, only when on and only from the PC', async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
    return Response.json({ message: { content: '' }, done_reason: 'load' });
  };
  const build = (enabled: boolean) =>
    buildServer({
      dbPath: ':memory:',
      config: configSchema.parse({ assistant: { enabled, numCtx: 8192 } }),
      deps: { run: createFakeDesktop(), fetch: fetcher },
    });
  const off = build(false);
  try {
    const res = await off.inject({ method: 'POST', url: '/trpc/assistant.warm', payload: {} });
    assert.deepEqual(res.json().result.data, { loading: false });
    assert.equal(bodies.length, 0);
  } finally {
    await off.close();
  }
  const on = build(true);
  try {
    const lan = await on.inject({
      method: 'POST',
      url: '/trpc/assistant.warm',
      remoteAddress: '192.0.2.20',
      payload: {},
    });
    assert.equal(lan.statusCode, 401);
    assert.equal(bodies.length, 0);
    const res = await on.inject({ method: 'POST', url: '/trpc/assistant.warm', payload: {} });
    assert.deepEqual(res.json().result.data, { loading: true });
    await on.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'metti le cuffie' } });
    const [warm, ask] = bodies;
    assert.deepEqual(warm?.messages, []);
    assert.equal(warm?.keep_alive, '30m');
    assert.deepEqual(warm?.options, ask?.options);
    assert.equal(ask?.keep_alive, '30m');
  } finally {
    await on.close();
  }
});

void test('A1: conversationId replays previous request and answer text only, and resets on newConversation', async () => {
  const seenRequests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  let chatCall = 0;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (_input, init) => {
        const body = chatBodySchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        seenRequests.push(body);
        chatCall += 1;
        if (chatCall === 1) {
          return Response.json({
            prompt_eval_count: 100,
            message: { content: '', tool_calls: [{ function: { name: 'notes_open', arguments: {} } }] },
          });
        }
        if (chatCall === 2) {
          return Response.json({
            prompt_eval_count: 150,
            message: { content: 'Hai una nota sul latte.', tool_calls: [] },
          });
        }
        return Response.json({
          prompt_eval_count: 180,
          message: { content: '', tool_calls: [] },
        });
      },
    },
  });
  try {
    await app.inject({
      method: 'POST',
      url: '/trpc/notes.add',
      payload: { text: 'SECRET_TOOL_NOTE_PAYLOAD_42' },
    });
    const conv1 = trpcResult(
      await app.inject({ method: 'POST', url: '/trpc/assistant.newConversation', payload: {} }),
      z.object({ conversationId: z.string() }),
    ).conversationId;

    const first = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'che note ho oggi?', conversationId: conv1 },
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().result.data.text, 'Hai una nota sul latte.');
    // Tool result reached the second call of turn 1.
    assert.equal(JSON.stringify(seenRequests[1]).includes('SECRET_TOOL_NOTE_PAYLOAD_42'), true);

    // Second turn in the same conversation sees turn 1 user + assistant text, without tool results.
    const second = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'puoi aggiungerlo per domani?', conversationId: conv1 },
    });
    assert.equal(second.statusCode, 200);
    const secondMessages = seenRequests[2]?.messages ?? [];
    assert.equal(JSON.stringify(secondMessages).includes('SECRET_TOOL_NOTE_PAYLOAD_42'), false);
    assert.equal(
      secondMessages.some((m) => m.role === 'tool'),
      false,
    );
    assert.deepEqual(
      secondMessages.slice(1).map(({ role, content }) => ({ role, content })),
      [
        { role: 'user', content: 'che note ho oggi?' },
        { role: 'assistant', content: 'Hai una nota sul latte.' },
        { role: 'user', content: 'puoi aggiungerlo per domani?' },
      ],
    );

    // Different conversationId does not receive conv1 turns.
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'domanda in altra chat', conversationId: 'conv-other' },
    });
    const otherMessages = seenRequests[3]?.messages ?? [];
    assert.deepEqual(
      otherMessages.slice(1).map(({ role, content }) => ({ role, content })),
      [{ role: 'user', content: 'domanda in altra chat' }],
    );

    // Starting a newConversation clears prior turns from context too.
    const conv2 = trpcResult(
      await app.inject({ method: 'POST', url: '/trpc/assistant.newConversation', payload: {} }),
      z.object({ conversationId: z.string() }),
    ).conversationId;
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'nuova conversazione', conversationId: conv2 },
    });
    const newConvMessages = seenRequests[4]?.messages ?? [];
    assert.deepEqual(
      newConvMessages.slice(1).map(({ role, content }) => ({ role, content })),
      [{ role: 'user', content: 'nuova conversazione' }],
    );
  } finally {
    await app.close();
  }
});

void test('A2: conversation context keeps at most the newest 6 turns and fits under num_ctx - 512', async () => {
  // Unit check of the helper budget & 6-turn cap.
  const synthetic = Array.from({ length: 8 }, (_, index) => ({
    request: `req-${index}-${'x'.repeat(60)}`,
    outcome: `ans-${index}-${'y'.repeat(60)}`,
  }));
  assert.deepEqual(
    buildConversationMessages(synthetic, 5000).map((m) => m.content.slice(0, 5)),
    ['req-2', 'ans-2', 'req-3', 'ans-3', 'req-4', 'ans-4', 'req-5', 'ans-5', 'req-6', 'ans-6', 'req-7', 'ans-7'],
  );
  // Tight budget drops older turns while preserving the newest pair(s).
  assert.deepEqual(
    buildConversationMessages(synthetic, 110).map((m) => m.content.slice(0, 5)),
    ['req-6', 'ans-6', 'req-7', 'ans-7'],
  );

  // End-to-end ask check: with 8 turns in history, newest ask sees only the newest 6 (and respects tight numCtx).
  const seenInSmallCtx: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  let answerIndex = 0;
  // A wide context, so this case checks the 6-turn cap alone; the budget is covered by the helper checks above.
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true, numCtx: 32768 } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (_input, init) => {
        const body = chatBodySchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        seenInSmallCtx.push(body);
        if (!body.messages.some((m) => m.role === 'tool')) {
          return Response.json({
            prompt_eval_count: 100,
            message: { content: '', tool_calls: [{ function: { name: 'notes_open', arguments: {} } }] },
          });
        }
        answerIndex += 1;
        return Response.json({
          prompt_eval_count: 120,
          message: { content: `risposta-${answerIndex}`, tool_calls: [] },
        });
      },
    },
  });
  try {
    const convId = 'conv-cap-6';
    for (let i = 1; i <= 8; i += 1) {
      await app.inject({
        method: 'POST',
        url: '/trpc/assistant.ask',
        payload: { text: `turno-${i}`, conversationId: convId },
      });
    }
    const ninth = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'turno-9', conversationId: convId },
    });
    assert.equal(ninth.statusCode, 200);
    // 2 fetch calls per ask -> index 16 is the first call of turn 9.
    const ninthMessages = seenInSmallCtx[16]?.messages ?? [];
    const userHistory = ninthMessages.filter((m) => m.role === 'user').map((m) => m.content);
    assert.deepEqual(userHistory, ['turno-3', 'turno-4', 'turno-5', 'turno-6', 'turno-7', 'turno-8', 'turno-9']);
  } finally {
    await app.close();
  }
});

void test('A3: deck cannot use conversation procedures while owner-desk shares the active conversation', async () => {
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async () =>
        Response.json({
          prompt_eval_count: 100,
          message: { content: '', tool_calls: [] },
        }),
    },
  });
  try {
    const deckCode = trpcResult(
      await app.inject({ method: 'POST', url: '/trpc/pairing.createCode', payload: {} }),
      z.object({ code: z.string() }),
    ).code;
    const deckToken = trpcResult(
      await app.inject({
        method: 'POST',
        url: '/trpc/pairing.redeem',
        remoteAddress: '192.0.2.21',
        payload: { code: deckCode, deviceName: 'Deck phone' },
      }),
      z.object({ token: z.string() }),
    ).token;

    const ownerCode = trpcResult(
      await app.inject({ method: 'POST', url: '/trpc/pairing.createCode', payload: { scope: 'owner-desk' } }),
      z.object({ code: z.string() }),
    ).code;
    const ownerToken = trpcResult(
      await app.inject({
        method: 'POST',
        url: '/trpc/pairing.redeem',
        remoteAddress: '192.0.2.22',
        payload: { code: ownerCode, deviceName: 'Owner phone' },
      }),
      z.object({ token: z.string() }),
    ).token;

    // Deck device is FORBIDDEN on ask, conversation, newConversation.
    const deckAsk = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      remoteAddress: '192.0.2.21',
      headers: { authorization: `Bearer ${deckToken}` },
      payload: { text: 'ciao' },
    });
    assert.equal(deckAsk.statusCode, 403);
    assert.equal(deckAsk.json().error.data.code, 'FORBIDDEN');

    // Host starts a turn on the active conversation.
    const initialConv = trpcResult(
      await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' }),
      z.object({ conversationId: z.string() }),
    ).conversationId;
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'dal pc', conversationId: initialConv },
    });

    // Owner phone sees the same conversationId and turn, and can continue it.
    const phoneConv = trpcResult(
      await app.inject({
        method: 'GET',
        url: '/trpc/assistant.conversation',
        remoteAddress: '192.0.2.22',
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      conversationPayloadSchema,
    );
    assert.equal(phoneConv.conversationId, initialConv);
    assert.deepEqual(
      phoneConv.turns.map((t) => t.request),
      ['dal pc'],
    );

    const phoneAsk = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      remoteAddress: '192.0.2.22',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { text: 'dal telefono', conversationId: initialConv },
    });
    assert.equal(phoneAsk.statusCode, 200);

    // Host sees both turns after owner phone asked.
    const hostConv = trpcResult(
      await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' }),
      conversationPayloadSchema,
    );
    assert.deepEqual(
      hostConv.turns.map((t) => t.request),
      ['dal pc', 'dal telefono'],
    );

    // Owner phone can start a new conversation.
    const resetRes = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.newConversation',
      remoteAddress: '192.0.2.22',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    assert.equal(resetRes.statusCode, 200);
    const nextConvId = trpcResult(resetRes, z.object({ conversationId: z.string() })).conversationId;
    assert.notEqual(nextConvId, initialConv);
  } finally {
    await app.close();
  }
});

void test('palette ask turn with conversationId lands in the active conversation and shares context', async () => {
  const prompts: string[][] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (_url, init) => {
        const body = chatBodySchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        prompts.push(body.messages.filter((m) => m.role !== 'system').map((m) => m.content));
        return Response.json({ prompt_eval_count: 60, message: { content: 'Risposta ricevuta.' } });
      },
    },
  });
  try {
    const initial = trpcResult(
      await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' }),
      conversationPayloadSchema,
    );
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'primo turno chat', conversationId: initial.conversationId },
    });
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'turno dalla palette', conversationId: initial.conversationId },
    });
    const after = trpcResult(
      await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' }),
      conversationPayloadSchema,
    );
    assert.equal(after.conversationId, initial.conversationId);
    assert.deepEqual(
      after.turns.map((turn) => turn.request),
      ['primo turno chat', 'turno dalla palette'],
    );
    assert.deepEqual(prompts[1], ['primo turno chat', 'Risposta ricevuta.', 'turno dalla palette']);
  } finally {
    await app.close();
  }
});

void test('A3: cancelled turn says Richiesta interrotta while unreachable model keeps its message', async (t) => {
  for (const scenario of ['abort-planning', 'abort-second-pass', 'unreachable'] as const) {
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
      const actions = router({
        notes: router({
          open: protectedProcedure
            .meta({ label: 'Post-it aperti', description: 'List open notes', assistantRead: true })
            .query(() => [{ text: 'latte' }]),
        }),
      });
      const history = createAssistantHistory(db, { warn: () => {} });
      let calls = 0;
      const assistant = createAssistantRouter(
        () => actions,
        createConfirmations(),
        async (_url, init) => {
          calls += 1;
          if (scenario === 'unreachable') throw new Error('connect ECONNREFUSED');
          if (scenario === 'abort-planning' || (scenario === 'abort-second-pass' && calls === 2)) {
            controller.abort();
            throw init?.signal?.reason ?? new Error('Aborted');
          }
          return Response.json({
            prompt_eval_count: 100,
            message: { content: '', tool_calls: [{ function: { name: 'notes_open', arguments: {} } }] },
          });
        },
        { warn: () => {} },
        createLlmGate(),
        history,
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
        .ask({ text: 'che note ho?' });
      const saved = history.list();
      if (scenario === 'unreachable') {
        assert.equal(saved[0]?.status, 'model_unavailable');
        assert.equal(result.text, 'Il modello locale non è disponibile.');
      } else {
        assert.equal(saved[0]?.status, 'cancelled');
        assert.equal(result.text, 'Richiesta interrotta.');
      }
    });
  }
});

void test('A1 and A2: no tool call with text answers cleanly; empty text stays unsupported', async (t) => {
  let replyContent = '';
  let executed = 0;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        demo: router({
          ping: protectedProcedure.meta({ label: 'Ping', description: 'Run ping action' }).mutation(() => {
            executed += 1;
            return { ok: true };
          }),
        }),
      },
      fetch: async () => Response.json({ prompt_eval_count: 80, message: { content: replyContent, tool_calls: [] } }),
    },
  });
  t.after(() => app.close());

  replyContent = '  Ciao! Dimmi pure cosa ti serve.  ';
  const answeredRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'Test' },
  });
  assert.equal(answeredRes.statusCode, 200, answeredRes.body);
  const answered = answeredRes.json().result.data;
  assert.deepEqual(answered.steps, []);
  assert.equal(answered.text, 'Ciao! Dimmi pure cosa ti serve.');
  assert.equal(executed, 0);

  replyContent = '   ';
  const unsupportedRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'apri il frigo' },
  });
  assert.equal(unsupportedRes.statusCode, 200, unsupportedRes.body);
  const unsupported = unsupportedRes.json().result.data;
  assert.deepEqual(unsupported.steps, []);
  assert.equal(unsupported.text, 'Non so ancora farlo: apri il frigo');
  assert.equal(executed, 0);

  const history = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(history.length, 2);
  assert.equal(history[0].status, 'unsupported');
  assert.equal(history[0].outcome, 'Non so ancora farlo: apri il frigo');
  assert.equal(history[1].status, 'answered');
  assert.equal(history[1].outcome, 'Ciao! Dimmi pure cosa ti serve.');
});
