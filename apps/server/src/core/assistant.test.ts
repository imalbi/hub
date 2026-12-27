import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callTRPCProcedure } from '@trpc/server';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { openDb } from '../db/index.ts';
import { configSchema } from './config.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { createDeviceSockets, type Client } from './auth.ts';
import {
  buildConversationMessages,
  createAssistantRouter,
  deniedPrefixes,
  type AssistantStreamEvent,
} from './assistant.ts';
import { testLlm } from '../testing/llm.ts';
import { createAssistantHistory } from './assistant-history.ts';
import { createConfirmations } from './confirmations.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { localModelsUrl, localUrl } from './llm-http.ts';
import { defineModule } from './module.ts';
import { listActions } from './registry.ts';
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
      usage: { prompt_tokens: 100 },
      choices: [
        {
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
        },
      ],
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
    assert.equal(tools.body.includes('assistant_history'), false);
    assert.equal(tools.body.includes('assistant_conversation'), false);
    assert.equal(tools.body.includes('assistant_newConversation'), false);
    assert.equal(tools.body.includes('assistant_removeHistory'), false);
    assert.equal(tools.body.includes('assistant_clearHistory'), false);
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
          usage: { prompt_tokens: count },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ function: { name: 'audio_setOutput', arguments: { label: 'Cuffie' } } }],
              },
            },
          ],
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
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ function: { name: 'system_powerOff', arguments: { confirmed: true } } }],
              },
            },
          ],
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

void test('warm probes the local runtime models endpoint, only when on and only from the PC', async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    const address = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    calls.push({ url: address, method: init?.method ?? 'GET' });
    return Response.json({ choices: [{ message: { content: '' } }] });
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
    assert.equal(calls.length, 0);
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
    assert.equal(calls.length, 0);
    const res = await on.inject({ method: 'POST', url: '/trpc/assistant.warm', payload: {} });
    assert.deepEqual(res.json().result.data, { loading: true });
    await on.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'metti le cuffie' } });
    assert.deepEqual(calls[0], { url: localModelsUrl, method: 'GET' });
    assert.equal(calls[1]?.url, localUrl);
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
            usage: { prompt_tokens: 100 },
            choices: [{ message: { content: '', tool_calls: [{ function: { name: 'notes_open', arguments: {} } }] } }],
          });
        }
        if (chatCall === 2) {
          return Response.json({
            usage: { prompt_tokens: 150 },
            choices: [{ message: { content: 'Hai una nota sul latte.', tool_calls: [] } }],
          });
        }
        return Response.json({
          usage: { prompt_tokens: 180 },
          choices: [{ message: { content: '', tool_calls: [] } }],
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
    assert.equal(JSON.stringify(secondMessages.slice(1)).includes('SECRET_TOOL_NOTE_PAYLOAD_42'), false);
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
            usage: { prompt_tokens: 100 },
            choices: [{ message: { content: '', tool_calls: [{ function: { name: 'notes_open', arguments: {} } }] } }],
          });
        }
        answerIndex += 1;
        return Response.json({
          usage: { prompt_tokens: 120 },
          choices: [{ message: { content: `risposta-${answerIndex}`, tool_calls: [] } }],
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
        Response.json({ usage: { prompt_tokens: 100 }, choices: [{ message: { content: '', tool_calls: [] } }] }),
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
        return Response.json({
          usage: { prompt_tokens: 60 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ function: { name: 'hub_answer', arguments: { text: 'Risposta ricevuta.' } } }],
              },
            },
          ],
        });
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
        { warn: () => {} },
        history,
        undefined,
        undefined,
        undefined,
        testLlm(async (_url, init) => {
          calls += 1;
          if (scenario === 'unreachable') throw new Error('connect ECONNREFUSED');
          if (scenario === 'abort-planning' || (scenario === 'abort-second-pass' && calls === 2)) {
            controller.abort();
            throw init?.signal?.reason ?? new Error('Aborted');
          }
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [{ message: { content: '', tool_calls: [{ function: { name: 'notes_open', arguments: {} } }] } }],
          });
        }),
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
      fetch: async () =>
        Response.json({
          usage: { prompt_tokens: 80 },
          choices: [
            {
              message: replyContent.trim()
                ? { content: '', tool_calls: [{ function: { name: 'hub_answer', arguments: { text: replyContent } } }] }
                : { content: replyContent, tool_calls: [] },
            },
          ],
        }),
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

void test('B1: askStream streams read-tool reply chunks in order and emits single chunk for answered replies', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });

  const history = createAssistantHistory(db, { warn: () => {} });
  const confirmations = createConfirmations();
  const encoder = new TextEncoder();
  let mode: 'read' | 'plain' | 'unsupported' = 'read';
  let noteContent = '';

  const testApp = router({
    notes: router({
      open: protectedProcedure
        .meta({ label: 'Leggi note', description: 'Read notes', assistantRead: true })
        .query(() => ({ notes: ['Latte', 'Pane'] })),
    }),
  });

  const assistant = createAssistantRouter(
    () => testApp,
    confirmations,
    { warn: () => {} },
    history,
    undefined,
    undefined,
    undefined,
    testLlm(async (_url, init) => {
      const body = z
        .object({
          stream: z.boolean().optional(),
          messages: z.array(z.object({ role: z.string(), content: z.string() })),
        })
        .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
      if (mode === 'plain') {
        assert.equal(body.stream, false);
        return Response.json({
          usage: { prompt_tokens: 60 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ function: { name: 'hub_answer', arguments: { text: noteContent } } }],
              },
            },
          ],
        });
      }
      if (mode === 'unsupported') {
        return Response.json({
          usage: { prompt_tokens: 60 },
          choices: [{ message: { content: '   ', tool_calls: [] } }],
        });
      }
      const hasToolMsg = body.messages.some((msg) => msg.role === 'tool');
      if (!hasToolMsg) {
        return Response.json({
          usage: { prompt_tokens: 75 },
          choices: [{ message: { content: '', tool_calls: [{ function: { name: 'notes_open', arguments: {} } }] } }],
        });
      }
      assert.equal(body.stream, true);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hai due ' } }] })}\n\n`),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'note: Latte e Pane.' } }], usage: { prompt_tokens: 90 } })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }),
  );

  const caller = assistant.createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: configSchema.parse({ assistant: { enabled: true } }),
    client: { kind: 'loopback' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });

  async function collectStream(text: string): Promise<AssistantStreamEvent[]> {
    const events: AssistantStreamEvent[] = [];
    const iterable = await caller.askStream({ text, requestId: randomUUID() });
    for await (const event of iterable) {
      events.push(event);
    }
    return events;
  }

  const readEvents = await collectStream('che note ho?');
  const readChunks = readEvents.filter(
    (ev): ev is Extract<AssistantStreamEvent, { type: 'chunk' }> => ev.type === 'chunk',
  );
  const readDone = readEvents.at(-1);
  assert.deepEqual(
    readChunks.map((c) => c.text),
    ['Hai due ', 'note: Latte e Pane.'],
  );
  assert.equal(readDone?.type, 'done');
  assert.equal(readDone?.answer.text, readChunks.map((c) => c.text).join(''));
  assert.equal(readDone?.answer.steps.length, 1);

  mode = 'plain';
  noteContent = 'Risposta diretta.';
  const plainEvents = await collectStream('spiegami Hub');
  assert.deepEqual(
    plainEvents.filter((ev) => ev.type === 'chunk'),
    [{ type: 'chunk', text: 'Risposta diretta.' }],
  );
  const plainDone = plainEvents.at(-1);
  assert.equal(plainDone?.type, 'done');
  assert.equal(plainDone?.answer.text, 'Risposta diretta.');

  mode = 'unsupported';
  const unsupportedEvents = await collectStream('fai il caffe');
  assert.equal(
    unsupportedEvents.some((ev) => ev.type === 'chunk'),
    false,
  );
  const unsupportedDone = unsupportedEvents.at(-1);
  assert.equal(unsupportedDone?.type, 'done');
  assert.equal(unsupportedDone?.answer.text, 'Non so ancora farlo: fai il caffe');
});

void test('askStream streams the cloud read reply in pieces and asks the provider for a stream', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });

  const history = createAssistantHistory(db, { warn: () => {} });
  const confirmations = createConfirmations();
  const encoder = new TextEncoder();
  const secondPassStreams: Array<boolean | undefined> = [];
  const testApp = router({
    notes: router({
      open: protectedProcedure
        .meta({ label: 'Leggi note', description: 'Read notes', assistantRead: true })
        .query(() => ({ notes: ['Latte', 'Pane'] })),
    }),
  });
  const sse = (...parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts)
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`),
          );
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

  const config = configSchema.parse({
    assistant: {
      enabled: true,
      cloud: { mode: 'preferred', url: 'https://cloud.example/v1', apiKey: 'test-key', model: 'qwen' },
    },
  });
  const assistant = createAssistantRouter(
    () => testApp,
    confirmations,
    { warn: () => {} },
    history,
    undefined,
    undefined,
    undefined,
    testLlm(
      async (_url, init) => {
        const body = z
          .object({
            stream: z.boolean().optional(),
            messages: z.array(z.object({ role: z.string(), content: z.string() })),
          })
          .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        if (!body.messages.at(-1)?.content.startsWith('Risultato letto da Hub')) {
          return Response.json({
            usage: { prompt_tokens: 75 },
            choices: [
              { message: { content: null, tool_calls: [{ function: { name: 'notes_open', arguments: '{}' } }] } },
            ],
          });
        }
        secondPassStreams.push(body.stream);
        if (body.stream === true)
          return new Response(sse('Hai due ', 'note: Latte e Pane.'), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        return Response.json({
          usage: { prompt_tokens: 90 },
          choices: [{ message: { content: 'Hai due note: Latte e Pane.' } }],
        });
      },
      { config: config.assistant },
    ),
  );

  const caller = assistant.createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config,
    client: { kind: 'loopback' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });

  const events: AssistantStreamEvent[] = [];
  for await (const event of await caller.askStream({ text: 'che note ho?', requestId: randomUUID() }))
    events.push(event);
  const chunks = events.flatMap((event) => (event.type === 'chunk' ? [event.text] : []));
  const done = events.at(-1);
  assert.deepEqual(secondPassStreams, [true]);
  assert.deepEqual(chunks, ['Hai due ', 'note: Latte e Pane.']);
  assert.equal(done?.type, 'done');
  assert.equal(done?.answer.text, chunks.join(''));
});

void test('B4: askStream refuses deck devices and agents and stays hidden from registry and MCP', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });

  const history = createAssistantHistory(db, { warn: () => {} });
  const confirmations = createConfirmations();
  const emptyRouter = router({});
  const assistant = createAssistantRouter(
    () => emptyRouter,
    confirmations,
    { warn: () => {} },
    history,
    undefined,
    undefined,
    undefined,
    testLlm(async () =>
      Response.json({ usage: { prompt_tokens: 50 }, choices: [{ message: { content: 'no', tool_calls: [] } }] }),
    ),
  );

  for (const ctx of [
    {
      db,
      files,
      jobs,
      run: createFakeDesktop(),
      config: configSchema.parse({ assistant: { enabled: true } }),
      client: { kind: 'device' as const, deviceId: 1, expiresAt: Date.now() + 60_000, scope: 'deck' as const },
      remoteAddress: '198.51.100.50',
      sockets: createDeviceSockets(),
      restart: () => false,
    },
    {
      db,
      files,
      jobs,
      run: createFakeDesktop(),
      config: configSchema.parse({ assistant: { enabled: true } }),
      client: { kind: 'agent' as const, agentId: 1, name: 'codex' },
      remoteAddress: '127.0.0.1',
      sockets: createDeviceSockets(),
      restart: () => false,
    },
    {
      db,
      files,
      jobs,
      run: createFakeDesktop(),
      config: configSchema.parse({ assistant: { enabled: true } }),
      client: { kind: 'loopback' as const },
      agentRequest: true,
      remoteAddress: '127.0.0.1',
      sockets: createDeviceSockets(),
      restart: () => false,
    },
  ]) {
    const caller = assistant.createCaller(ctx);
    await assert.rejects(
      async () => {
        for await (const event of await caller.askStream({ text: 'ciao', requestId: randomUUID() })) {
          assert.fail(`Unexpected event: ${event.type}`);
        }
      },
      { code: 'FORBIDDEN' },
    );
  }

  assert.equal(
    listActions(router({ assistant })).some((action) => action.path.includes('askStream')),
    false,
  );

  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: { run: createFakeDesktop() },
  });
  t.after(() => app.close());

  const registryRes = await app.inject({ method: 'GET', url: '/trpc/registry.list' });
  assert.equal(registryRes.statusCode, 200, registryRes.body);
  assert.equal(registryRes.body.includes('askStream'), false);

  const issued = await app.inject({
    method: 'POST',
    url: '/trpc/agents.create',
    payload: { name: 'codex' },
  });
  assert.equal(issued.statusCode, 200, issued.body);
  const { token } = trpcResult(issued, z.object({ token: z.string() }));

  const mcpTools = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(mcpTools.statusCode, 200, mcpTools.body);
  assert.equal(mcpTools.body.includes('askStream'), false);
});

void test('askStream idempotency: reattach within grace keeps run alive, replays finished run, isolates callers, aborts on stop, and requires requestId', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });

  const history = createAssistantHistory(db, { warn: () => {} });
  const confirmations = createConfirmations();
  const encoder = new TextEncoder();

  let actionCalls = 0;
  let fetchCalls = 0;
  let scenario: 'reattach' | 'replay' | 'stop' | 'isolated' = 'reattach';
  let releaseSecondChunk = () => {};
  const holdChunkPromise = new Promise<void>((resolve) => {
    releaseSecondChunk = resolve;
  });
  let notifyAbortObserved = () => {};
  let abortObservedPromise = new Promise<void>((resolve) => {
    notifyAbortObserved = resolve;
  });
  let isolatedReplyIndex = 0;

  const testApp = router({
    notes: router({
      ping: protectedProcedure.meta({ label: 'Esegui ping', description: 'Run side-effect mutation' }).mutation(() => {
        actionCalls += 1;
        return { ok: true, count: actionCalls };
      }),
      open: protectedProcedure
        .meta({ label: 'Leggi note', description: 'Read notes', assistantRead: true })
        .query(() => ({ notes: ['Latte'] })),
    }),
  });

  const assistant = createAssistantRouter(
    () => testApp,
    confirmations,
    { warn: () => {} },
    history,
    () => new Set(),
    { detachGraceMs: 40 },
    undefined,
    testLlm(async (_url, init) => {
      fetchCalls += 1;
      const body = z
        .object({
          stream: z.boolean().optional(),
          messages: z.array(z.object({ role: z.string(), content: z.string() })),
        })
        .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));

      if (scenario === 'isolated') {
        isolatedReplyIndex += 1;
        return Response.json({
          usage: { prompt_tokens: 60 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [
                  { function: { name: 'hub_answer', arguments: { text: `Risposta caller ${isolatedReplyIndex}` } } },
                ],
              },
            },
          ],
        });
      }

      const hasToolMsg = body.messages.some((msg) => msg.role === 'tool');
      if (!hasToolMsg) {
        return Response.json({
          usage: { prompt_tokens: 75 },
          choices: [
            {
              message: {
                content: '',
                tool_calls:
                  scenario === 'reattach'
                    ? [
                        { function: { name: 'notes_ping', arguments: {} } },
                        { function: { name: 'notes_open', arguments: {} } },
                      ]
                    : [{ function: { name: 'notes_open', arguments: {} } }],
              },
            },
          ],
        });
      }

      assert.equal(body.stream, true);
      if (scenario === 'replay') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Uno ' } }] })}\n\n`),
            );
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: 'Due.' } }], usage: { prompt_tokens: 85 } })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }

      const currentScenario = scenario;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let closed = false;
          const onAbort = () => {
            notifyAbortObserved();
            if (!closed) {
              closed = true;
              controller.close();
            }
          };
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          try {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Prima ' } }] })}\n\n`),
            );
            if (currentScenario === 'reattach') {
              await holdChunkPromise;
              if (!closed && !init?.signal?.aborted) {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ choices: [{ delta: { content: 'parte.' } }], usage: { prompt_tokens: 90 } })}\n\n`,
                  ),
                );
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              }
            } else {
              await new Promise<void>((resolve) => {
                if (init?.signal?.aborted) {
                  resolve();
                  return;
                }
                init?.signal?.addEventListener('abort', () => resolve(), { once: true });
              });
            }
          } finally {
            init?.signal?.removeEventListener('abort', onAbort);
            if (!closed) {
              closed = true;
              controller.close();
            }
          }
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }),
  );

  function makeCtx(client: Client) {
    return {
      db,
      files,
      jobs,
      run: createFakeDesktop(),
      config: configSchema.parse({ assistant: { enabled: true } }),
      client,
      remoteAddress: client.kind === 'loopback' ? '127.0.0.1' : '198.51.100.40',
      sockets: createDeviceSockets(),
      restart: () => false,
    };
  }

  function isAsyncStream(value: unknown): value is AsyncIterable<AssistantStreamEvent> {
    return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
  }

  async function subscribeRaw(
    ctx: ReturnType<typeof makeCtx>,
    rawInput: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const result: unknown = await callTRPCProcedure({
      router: assistant,
      path: 'askStream',
      type: 'subscription',
      ctx,
      getRawInput: async () => rawInput,
      signal,
      batchIndex: 0,
    });
    assert.ok(isAsyncStream(result));
    return result;
  }

  const loopbackCtx = makeCtx({ kind: 'loopback' });

  // 1. Reattach within grace period runs the mutation once and streams the full answer to the second subscriber.
  const reattachId = randomUUID();
  const sub1Abort = new AbortController();
  const sub1Iterable = await subscribeRaw(
    loopbackCtx,
    { text: 'fai ping e leggi le notes', requestId: reattachId },
    sub1Abort.signal,
  );
  const sub1Events: AssistantStreamEvent[] = [];
  for await (const ev of sub1Iterable) {
    sub1Events.push(ev);
    if (ev.type === 'chunk') {
      sub1Abort.abort();
      break;
    }
  }
  assert.deepEqual(sub1Events, [{ type: 'chunk', text: 'Prima ' }]);

  await new Promise((resolve) => setTimeout(resolve, 10));
  const sub2Iterable = await subscribeRaw(loopbackCtx, { text: 'fai ping e leggi le notes', requestId: reattachId });
  releaseSecondChunk();
  const sub2Events: AssistantStreamEvent[] = [];
  for await (const ev of sub2Iterable) {
    sub2Events.push(ev);
  }
  assert.equal(actionCalls, 1);
  assert.deepEqual(
    sub2Events.filter((ev) => ev.type === 'chunk'),
    [
      { type: 'chunk', text: 'Prima ' },
      { type: 'chunk', text: 'parte.' },
    ],
  );
  const sub2Done = sub2Events.at(-1);
  assert.equal(sub2Done?.type, 'done');
  assert.equal(sub2Done?.answer.text, 'Prima parte.');
  assert.equal(typeof sub2Done?.answer.historyId, 'number');
  assert.equal(history.list().length, 1);

  // 2. Repeating the same requestId after finish replays chunks and done without calling the model again.
  scenario = 'replay';
  const replayId = randomUUID();
  const fetchCountBeforeReplay = fetchCalls;
  const firstRunEvents: AssistantStreamEvent[] = [];
  for await (const ev of await subscribeRaw(loopbackCtx, { text: 'ripeti note', requestId: replayId })) {
    firstRunEvents.push(ev);
  }
  const fetchCountAfterFirstRun = fetchCalls;
  assert.equal(fetchCountAfterFirstRun - fetchCountBeforeReplay, 2);

  const replayEvents: AssistantStreamEvent[] = [];
  for await (const ev of await subscribeRaw(loopbackCtx, { text: 'ripeti note', requestId: replayId })) {
    replayEvents.push(ev);
  }
  assert.equal(fetchCalls, fetchCountAfterFirstRun);
  assert.deepEqual(replayEvents, firstRunEvents);

  // 3. Stop with no reattach within the grace period aborts the PC fetch and marks history cancelled.
  scenario = 'stop';
  abortObservedPromise = new Promise<void>((resolve) => {
    notifyAbortObserved = resolve;
  });
  const stopId = randomUUID();
  const stopAbort = new AbortController();
  const stopIterable = await subscribeRaw(loopbackCtx, { text: 'ferma stream', requestId: stopId }, stopAbort.signal);
  for await (const ev of stopIterable) {
    if (ev.type === 'chunk') {
      stopAbort.abort();
      break;
    }
  }
  await abortObservedPromise;
  for (let i = 0; i < 20; i += 1) {
    if (history.list()[0]?.status === 'cancelled') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(history.list()[0]?.status, 'cancelled');

  // 4. Different caller with the same requestId does not read the first caller's run.
  scenario = 'isolated';
  const sharedId = randomUUID();
  const desk1 = makeCtx({ kind: 'device', deviceId: 11, expiresAt: Date.now() + 60_000, scope: 'owner-desk' });
  const desk2 = makeCtx({ kind: 'device', deviceId: 22, expiresAt: Date.now() + 60_000, scope: 'owner-desk' });

  const desk1Events: AssistantStreamEvent[] = [];
  for await (const ev of await subscribeRaw(desk1, { text: 'ciao 1', requestId: sharedId })) {
    desk1Events.push(ev);
  }
  const desk2Events: AssistantStreamEvent[] = [];
  for await (const ev of await subscribeRaw(desk2, { text: 'ciao 2', requestId: sharedId })) {
    desk2Events.push(ev);
  }
  const desk1Done = desk1Events.at(-1);
  const desk2Done = desk2Events.at(-1);
  assert.equal(desk1Done?.type, 'done');
  assert.equal(desk2Done?.type, 'done');
  assert.equal(desk1Done?.answer.text, 'Risposta caller 1');
  assert.equal(desk2Done?.answer.text, 'Risposta caller 2');
  assert.notEqual(desk1Done?.answer.historyId, desk2Done?.answer.historyId);

  // 5. Missing requestId is rejected by input validation.
  await assert.rejects(() => subscribeRaw(loopbackCtx, { text: 'senza id' }), { code: 'BAD_REQUEST' });
});

void test('B1: a follow-up with no module inherits the modules of the last 2 requests, and drops them after that', async () => {
  const toolSets: string[][] = [];
  const toolsSchema = z.object({ tools: z.array(z.object({ function: z.object({ name: z.string() }) })) });
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (_input, init) => {
        const body = toolsSchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        toolSets.push(body.tools.map((tool) => tool.function.name));
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [{ message: { content: 'Ok.', tool_calls: [] } }],
        });
      },
    },
  });
  try {
    // "schermo" names the system module; the other three requests name nothing.
    for (const text of ['spegni lo schermo', 'ancora una volta', 'grazie', 'va bene']) {
      const res = await app.inject({
        method: 'POST',
        url: '/trpc/assistant.ask',
        payload: { text, conversationId: 'conv-follow-up' },
      });
      assert.equal(res.statusCode, 200, text);
    }
    const offersSystem = toolSets.map((names) => names.some((name) => name.startsWith('system_')));
    assert.deepEqual(offersSystem, [true, true, true, false]);
  } finally {
    await app.close();
  }
});

void test('B2: an ask with the host token and its own conversationId leaves the desk conversation alone, also after a restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-conversation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hostToken = 'test-host-token';
  const seen: string[] = [];
  const build = () =>
    buildServer({
      dbPath: join(dir, 'hub.db'),
      hostToken,
      config: configSchema.parse({ assistant: { enabled: true } }),
      deps: {
        run: createFakeDesktop(),
        fetch: async (_input, init) => {
          seen.push(typeof init?.body === 'string' ? init.body : '');
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [{ message: { content: 'Ok.', tool_calls: [] } }],
          });
        },
      },
    });
  let app = build();
  t.after(() => app.close());
  const conversation = async () =>
    trpcResult(await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' }), conversationPayloadSchema);
  const desk = (await conversation()).conversationId;
  await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'ciao dal desk', conversationId: desk },
  });
  const script = (text: string) =>
    app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      headers: { authorization: `Bearer ${hostToken}` },
      payload: { text, conversationId: 'script-1' },
    });
  await script('prima domanda dello script');
  await script('seconda domanda dello script');
  // The script keeps its own context: its second request sees its first one, and nothing of the desk's.
  assert.ok(seen[2]?.includes('prima domanda dello script'));
  assert.equal(seen[2]?.includes('ciao dal desk'), false);
  assert.equal((await conversation()).conversationId, desk);
  assert.deepEqual(
    (await conversation()).turns.map((turn) => turn.request),
    ['ciao dal desk'],
  );

  await app.close();
  app = build();
  assert.equal((await conversation()).conversationId, desk);
});

void test('Acceptance 02: specialist ask offers only that module tools and uses its prompt and context while general chat stays unchanged', async (t) => {
  const calls: Array<{
    system: string;
    toolNames: string[];
  }> = [];

  const specialistModule = defineModule({
    name: 'workspec',
    specialist: {
      description: 'Annunci e candidature',
      prompt: 'Sei lo specialista Lavoro di test.',
      context: () => 'Candidature aperte: AVL Italia (inviata)',
    },
    create() {
      return {
        router: router({
          listJobs: protectedProcedure
            .meta({ label: 'Elenca offerte', description: 'Read job postings', assistantRead: true })
            .query(() => ({ jobs: ['AVL Italia'] })),
          markRejected: protectedProcedure
            .meta({ label: 'Segna scartata', description: 'Mark application rejected' })
            .mutation(() => ({ ok: true })),
        }),
      };
    },
  });

  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testModules: [specialistModule],
      fetch: async (_input, init) => {
        const body = z
          .object({
            messages: z.array(z.object({ role: z.string(), content: z.string() })),
            tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
          })
          .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        calls.push({
          system: body.messages[0]?.content ?? '',
          toolNames: (body.tools ?? []).map((tool) => tool.function.name),
        });
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ function: { name: 'hub_answer', arguments: { text: 'Risposta ricevuta.' } } }],
              },
            },
          ],
        });
      },
    },
  });
  t.after(() => app.close());

  const specRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'quali annunci ci sono?', specialist: 'workspec' },
  });
  assert.equal(specRes.statusCode, 200, specRes.body);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.system.includes('Sei lo specialista Lavoro di test.'));
  assert.ok(calls[0]?.system.includes('Candidature aperte: AVL Italia (inviata)'));
  assert.equal(calls[0]?.system.includes('Dati attuali di Hub:'), false);
  // Question in specialist mode offers only workspec read tools (+ hub helpers), never notes/calendar/audio.
  assert.ok(calls[0]?.toolNames.includes('workspec_listJobs'));
  assert.equal(calls[0]?.toolNames.includes('workspec_markRejected'), false);
  assert.equal(calls[0]?.toolNames.includes('notes_open'), false);
  assert.equal(calls[0]?.toolNames.includes('calendar_range'), false);

  // Thread history stores specialist turn under thread:workspec:1 and keeps general chat empty.
  const thread = trpcResult(
    await app.inject({ method: 'GET', url: '/trpc/assistant.thread?input=%7B%22writer%22%3A%22workspec%22%7D' }),
    z.object({
      writer: z.string(),
      conversationId: z.string(),
      currentTurns: z.array(z.object({ request: z.string().nullable() })),
      previousGroups: z.array(z.unknown()),
    }),
  );
  assert.equal(thread.conversationId, 'thread:workspec:1');
  assert.deepEqual(
    thread.currentTurns.map((turn) => turn.request),
    ['quali annunci ci sono?'],
  );

  // Pencil (newThread) starts thread:workspec:2 and folds thread:workspec:1 into previousGroups.
  const bumped = trpcResult(
    await app.inject({ method: 'POST', url: '/trpc/assistant.newThread', payload: { writer: 'workspec' } }),
    z.object({ conversationId: z.string(), index: z.number() }),
  );
  assert.equal(bumped.conversationId, 'thread:workspec:2');
  const afterNew = trpcResult(
    await app.inject({ method: 'GET', url: '/trpc/assistant.thread?input=%7B%22writer%22%3A%22workspec%22%7D' }),
    z.object({
      conversationId: z.string(),
      dividerAt: z.string().nullable(),
      currentTurns: z.array(z.unknown()),
      previousGroups: z.array(z.object({ conversationId: z.string(), turns: z.array(z.unknown()) })),
    }),
  );
  assert.equal(afterNew.conversationId, 'thread:workspec:2');
  assert.ok(afterNew.dividerAt);
  assert.equal(afterNew.currentTurns.length, 0);
  assert.equal(afterNew.previousGroups.length, 1);
  assert.equal(afterNew.previousGroups[0]?.conversationId, 'thread:workspec:1');

  // General chat stays unchanged (general prompt + all read tools, zero thread turns leaked).
  const generalConv = trpcResult(
    await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' }),
    conversationPayloadSchema,
  );
  assert.equal(generalConv.turns.length, 0);
  const genRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'leggi le note' },
  });
  assert.equal(genRes.statusCode, 200, genRes.body);
  assert.ok(calls[1]?.system.includes("Sei l'assistente di Hub"));
  assert.ok(calls[1]?.toolNames.includes('notes_open'));
});

void test('step 226 instant commands execute matched actions without model or cloud calls and fall back otherwise', async (t) => {
  let fetchCalls = 0;
  let failSetVolume = false;
  const runCalls: Array<{ bin: string; args: readonly string[] }> = [];
  const baseRun = createFakeDesktop();
  const specialistModule = defineModule({
    name: 'workspec',
    specialist: {
      description: 'Specialista test',
      prompt: 'Sei uno specialista di test.',
    },
    create() {
      return {
        router: router({
          ping: protectedProcedure
            .meta({ label: 'Ping', description: 'Read ping', assistantRead: true })
            .query(() => ({ ok: true })),
        }),
      };
    },
  });

  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: {
        enabled: true,
        cloud: { mode: 'preferred', url: 'https://cloud.example/v1', apiKey: 'test-key', model: 'qwen' },
      },
    }),
    deps: {
      testModules: [specialistModule],
      run: async (bin, args) => {
        runCalls.push({ bin, args });
        if (failSetVolume && bin === 'wpctl' && args[0] === 'set-volume') {
          return { stdout: '', stderr: 'sink unavailable', code: 1 };
        }
        return baseRun(bin, args);
      },
      fetch: async () => {
        fetchCalls += 1;
        return Response.json({
          choices: [{ message: { content: '', tool_calls: [] } }],
        });
      },
    },
  });
  t.after(() => app.close());

  // 1. Matched sentence executes via fake ctx.run with zero model/cloud calls and records done step + history.
  const matchedRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'volume al 30' },
  });
  assert.equal(matchedRes.statusCode, 200, matchedRes.body);
  const matchedData = trpcResult(
    matchedRes,
    z.object({
      text: z.string().optional(),
      steps: z.array(z.object({ path: z.string(), status: z.string() })),
      historyId: z.number().nullable(),
    }),
  );
  assert.equal(fetchCalls, 0);
  assert.equal(matchedData.text, 'Volume al 30%.');
  assert.equal(matchedData.steps.length, 1);
  assert.equal(matchedData.steps[0]?.path, 'audio.setVolume');
  assert.equal(matchedData.steps[0]?.status, 'done');
  assert.ok(runCalls.some((call) => call.bin === 'wpctl' && call.args[0] === 'set-volume' && call.args[2] === '0.3'));

  const historyAfterSuccess = trpcResult(
    await app.inject({ method: 'GET', url: '/trpc/assistant.history' }),
    z.array(z.object({ id: z.number(), status: z.string(), outcome: z.string().nullable() })),
  );
  const successTurn = historyAfterSuccess.find((entry) => entry.id === matchedData.historyId);
  assert.equal(successTurn?.status, 'success');
  assert.equal(successTurn?.outcome, 'Volume al 30%.');

  // 2. Unmatched sentence falls through to the model/cloud fetcher.
  const unmatchedRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'metti le cuffie' },
  });
  assert.equal(unmatchedRes.statusCode, 200, unmatchedRes.body);
  assert.equal(fetchCalls, 1);

  // 3. Matched path absent from available actions (hue is not loaded) falls through to the fetcher.
  const missingActionRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'spegni la luce' },
  });
  assert.equal(missingActionRes.statusCode, 200, missingActionRes.body);
  assert.equal(fetchCalls, 2);

  // 4. Failing action returns failure text and action_failed turn status with zero model/cloud calls.
  failSetVolume = true;
  const failedRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'volume al 30' },
  });
  assert.equal(failedRes.statusCode, 200, failedRes.body);
  const failedData = trpcResult(
    failedRes,
    z.object({
      text: z.string().optional(),
      steps: z.array(z.object({ path: z.string(), status: z.string() })),
      historyId: z.number().nullable(),
    }),
  );
  assert.equal(fetchCalls, 2);
  assert.ok(failedData.text?.startsWith('Non ci sono riuscito:'));
  assert.equal(failedData.steps.length, 1);
  assert.equal(failedData.steps[0]?.path, 'audio.setVolume');
  assert.equal(failedData.steps[0]?.status, 'failed');

  const historyAfterFail = trpcResult(
    await app.inject({ method: 'GET', url: '/trpc/assistant.history' }),
    z.array(z.object({ id: z.number(), status: z.string() })),
  );
  const failedTurn = historyAfterFail.find((entry) => entry.id === failedData.historyId);
  assert.equal(failedTurn?.status, 'action_failed');
  failSetVolume = false;

  // 5. With clarification or specialist set, matching sentences skip instant execution and reach the fetcher.
  const clarifiedRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: {
      text: 'pausa',
      clarification: { question: 'Quale azione?', reply: 'pausa' },
    },
  });
  assert.equal(clarifiedRes.statusCode, 200, clarifiedRes.body);
  assert.equal(fetchCalls, 3);

  const specialistRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: {
      text: 'alza il volume',
      specialist: 'workspec',
    },
  });
  assert.equal(specialistRes.statusCode, 200, specialistRes.body);
  assert.equal(fetchCalls, 4);
});

void test('A2: a specialist declared with chat false has a thread but refuses questions', async (t) => {
  let fetchCalls = 0;
  const quietModule = defineModule({
    name: 'quietspec',
    specialist: { description: 'Solo thread', prompt: '', label: 'Quieto', chat: false },
    create() {
      return { router: router({}) };
    },
  });
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      testModules: [quietModule],
      run: createFakeDesktop(),
      fetch: async () => {
        fetchCalls += 1;
        return Response.json({ choices: [{ message: { content: 'no', tool_calls: [] } }] });
      },
    },
  });
  t.after(() => app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'ci sei?', specialist: 'quietspec' },
  });
  assert.equal(res.statusCode, 404, res.body);
  assert.equal(fetchCalls, 0);

  const state = await app.inject({ method: 'GET', url: '/trpc/inbox.state' });
  assert.equal(state.statusCode, 200, state.body);
  assert.ok(state.body.includes('"label":"Quieto"') && state.body.includes('"chat":false'));
});

void test('A4: the Calendario specialist answers with its prompt and the calendar context, and offers calendar tools only', async (t) => {
  const calls: Array<{ system: string; toolNames: string[] }> = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (_input, init) => {
        const body = z
          .object({
            messages: z.array(z.object({ role: z.string(), content: z.string() })),
            tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
          })
          .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        calls.push({
          system: body.messages[0]?.content ?? '',
          toolNames: (body.tools ?? []).map((tool) => tool.function.name),
        });
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ function: { name: 'hub_answer', arguments: { text: 'Fatto.' } } }],
              },
            },
          ],
        });
      },
    },
  });
  t.after(() => app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'cosa ho in agenda?', specialist: 'calendar' },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.system.includes('specialista Calendario'));
  assert.ok(calls[0]?.system.includes('Calendario ('), 'the calendar context is in the prompt');
  assert.ok(calls[0]?.toolNames.includes('calendar_range'));
  assert.equal(calls[0]?.toolNames.includes('notes_open'), false);
});

void test('a specialist may declare a larger context; without it the 2,400 characters stay, and 40,000 is the ceiling', async (t) => {
  const systems: string[] = [];
  const spec = (name: string, maxContextChars?: number) =>
    defineModule({
      name,
      specialist: {
        description: 'Test',
        prompt: 'Sei uno specialista di test.',
        ...(maxContextChars === undefined ? {} : { maxContextChars }),
        context: () => Array.from({ length: 100 }, (_, index) => `riga-${index} ${'x'.repeat(90)}`).join('\n'),
      },
      create: () => ({ router: router({}) }),
    });
  assert.throws(() => spec('toolarge', 40_001));
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testModules: [spec('widespec', 20_000), spec('plainspec')],
      fetch: async (_input, init) => {
        const body = z
          .object({ messages: z.array(z.object({ content: z.string() })) })
          .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        systems.push(body.messages[0]?.content ?? '');
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ function: { name: 'hub_answer', arguments: { text: 'Ecco.' } } }],
              },
            },
          ],
        });
      },
    },
  });
  t.after(() => app.close());
  for (const specialist of ['widespec', 'plainspec']) {
    const res = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'che cosa dice?', specialist },
    });
    assert.equal(res.statusCode, 200, res.body);
  }
  assert.ok(systems[0]?.includes('riga-99'));
  assert.equal(systems[1]?.includes('riga-99'), false);
  assert.ok(systems[1]?.includes('riga-0'));
});
