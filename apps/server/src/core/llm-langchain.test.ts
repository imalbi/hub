import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgent, tool } from 'langchain';
import { z } from 'zod';
import {
  HubChatModel,
  disableLangSmithTracing,
  fromLangChainMessages,
  toLangChainMessages,
  toolTalkAsText,
} from './llm-langchain.ts';

const TRACING_ENV_VARS = [
  'LANGSMITH_TRACING_V2',
  'LANGCHAIN_TRACING_V2',
  'LANGSMITH_TRACING',
  'LANGCHAIN_TRACING',
  'LANGSMITH_API_KEY',
  'LANGCHAIN_API_KEY',
  'LANGSMITH_ENDPOINT',
  'LANGCHAIN_ENDPOINT',
] as const;

void test(
  'B4: with LangSmith tracing env vars set, no request leaves for LangSmith',
  { timeout: 15_000 },
  async (t) => {
    const saved = new Map<string, string | undefined>();
    for (const name of TRACING_ENV_VARS) saved.set(name, process.env[name]);
    const originalFetch = globalThis.fetch;
    const fetchCalls: string[] = [];

    t.after(() => {
      globalThis.fetch = originalFetch;
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchCalls.push(url);
      throw new Error(`Unexpected outbound fetch: ${url}`);
    };

    for (const mode of ['true', 'false'] as const) {
      process.env.LANGSMITH_TRACING_V2 = mode;
      process.env.LANGCHAIN_TRACING_V2 = mode;
      process.env.LANGSMITH_TRACING = mode;
      process.env.LANGCHAIN_TRACING = mode;
      process.env.LANGSMITH_API_KEY = 'lsv2_test_key_never_sent';
      process.env.LANGCHAIN_API_KEY = 'lsv2_test_key_never_sent';
      process.env.LANGSMITH_ENDPOINT = 'https://api.smith.langchain.example';
      process.env.LANGCHAIN_ENDPOINT = 'https://api.smith.langchain.example';

      let step = 0;
      const model = new HubChatModel(async () => {
        step += 1;
        if (step === 1) {
          return { text: '', calls: [{ function: { name: 'ping_read', arguments: { q: 'test' } } }] };
        }
        return { text: 'Risposta locale.', calls: [] };
      });
      const agent = createAgent({
        model,
        tools: [
          tool(async () => 'ok', {
            name: 'ping_read',
            description: 'Read ping',
            schema: z.object({ q: z.string() }),
          }),
        ],
      });
      disableLangSmithTracing();
      const result = await agent.invoke({ messages: [{ role: 'user', content: 'ciao' }] });
      assert.ok(result.messages.length >= 3);
      for (const name of TRACING_ENV_VARS) {
        assert.equal(process.env[name], undefined, `${name} should be deleted`);
      }
    }

    assert.deepEqual(fetchCalls, []);
  },
);

void test(
  'message conversion round-trips system, user, tool call, tool result, and plain reply',
  { timeout: 10_000 },
  () => {
    const original = [
      { role: 'system' as const, content: 'Regole.' },
      { role: 'user' as const, content: 'Che note ho?' },
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [{ function: { name: 'notes_open', arguments: { limit: 5 } } }],
      },
      { role: 'tool' as const, tool_name: 'notes_open', content: '["pane"]' },
      { role: 'assistant' as const, content: 'Hai una nota: pane.' },
    ];
    const converted = toLangChainMessages(original);
    const back = fromLangChainMessages(converted);
    assert.deepEqual(back, original);

    const asText = toolTalkAsText(original);
    assert.equal(
      asText.some((msg) => msg.role === 'tool'),
      false,
    );
    assert.equal(
      asText.some((msg) => msg.role === 'assistant' && msg.tool_calls !== undefined),
      false,
    );
  },
);
