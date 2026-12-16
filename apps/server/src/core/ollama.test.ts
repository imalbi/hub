import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cloudChat,
  localModelName,
  ollamaChat,
  ollamaChatStream,
  OllamaError,
  strataModelsUrl,
  strataUrl,
} from './ollama.ts';

void test('sends the context and tools and reads a non-streaming answer', async () => {
  let body: unknown;
  const fetcher: typeof fetch = async (_url, init) => {
    const requestBody = init?.body;
    assert.equal(typeof requestBody, 'string');
    if (typeof requestBody !== 'string') throw new Error('Expected JSON body');
    body = JSON.parse(requestBody);
    return Response.json({
      message: { content: 'ok', tool_calls: [{ function: { name: 'a', arguments: {} } }] },
      prompt_eval_count: 42,
    });
  };
  const tools = [{ type: 'function', function: { name: 'a', description: 'A', parameters: { type: 'object' } } }];
  const answer = await ollamaChat(fetcher, {
    model: 'test',
    messages: [{ role: 'user', content: 'hello' }],
    tools,
    numCtx: 2048,
  });
  assert.deepEqual(body, {
    model: 'test',
    messages: [{ role: 'user', content: 'hello' }],
    tools,
    stream: false,
    think: false,
    options: { num_ctx: 2048, temperature: 0 },
  });
  assert.equal(answer.text, 'ok');
  assert.equal(answer.calls[0]?.function.name, 'a');
  assert.equal(answer.promptEvalCount, 42);
});

void test('provider errors never expose the provider response', async () => {
  for (const fetcher of [
    async () => new Response('private provider text', { status: 500 }),
    async () => {
      throw new Error('private connection text');
    },
  ]) {
    await assert.rejects(
      ollamaChat(fetcher, { model: 'test', messages: [], numCtx: 1000 }),
      (error: unknown) => error instanceof OllamaError && !error.message.includes('private'),
    );
  }
});

void test('strata: routes OpenAI chat, tools, tool_call_id mapping, and json_schema', async () => {
  let seenUrl: unknown;
  let seenBody: unknown;
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const tools = [
    { type: 'function', function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object' } } },
  ];
  const fetcher: typeof fetch = async (url, init) => {
    seenUrl = url;
    seenBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
    return Response.json({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [{ function: { name: 'lookup', arguments: '{"id":7}' } }],
          },
        },
      ],
      usage: { prompt_tokens: 99 },
    });
  };
  const answer = await ollamaChat(fetcher, {
    model: 'strata:qwen4-35b-a3b-compact',
    messages: [
      { role: 'user', content: 'trova 7' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'lookup', arguments: { id: 7 } } }] },
      { role: 'tool', tool_name: 'lookup', content: '{"found":true}' },
    ],
    tools,
    format: schema,
    numCtx: 16384,
    keepAlive: '30m',
  });
  assert.equal(seenUrl, strataUrl);
  assert.deepEqual(seenBody, {
    model: 'qwen4-35b-a3b-compact',
    messages: [
      { role: 'user', content: 'trova 7' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'lookup', arguments: '{"id":7}' } }],
      },
      { role: 'tool', tool_call_id: 'call_0', content: '{"found":true}' },
    ],
    tools,
    stream: false,
    temperature: 0,
    reasoning_effort: 'none',
    response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema } },
  });
  assert.equal(answer.text, '');
  assert.deepEqual(answer.calls, [{ function: { name: 'lookup', arguments: { id: 7 } } }]);
  assert.equal(answer.promptEvalCount, 99);
});

void test('strata: empty messages checks /v1/models for warm load and masks errors', async () => {
  let seenUrl: unknown;
  const warm = await ollamaChat(
    async (url) => {
      seenUrl = url;
      return Response.json({ object: 'list', data: [] });
    },
    { model: 'strata:qwen4-35b-a3b-compact', messages: [], numCtx: 16384, keepAlive: '30m' },
  );
  assert.equal(seenUrl, strataModelsUrl);
  assert.deepEqual(warm, { text: '', calls: [], promptEvalCount: 0 });

  for (const fetcher of [
    async () => new Response('private strata error', { status: 503 }),
    async () => {
      throw new Error('private socket error');
    },
    async () =>
      Response.json({
        choices: [{ message: { content: '', tool_calls: [{ function: { name: 'a', arguments: '{bad' } }] } }],
      }),
  ]) {
    await assert.rejects(
      ollamaChat(fetcher, {
        model: 'strata:qwen4-35b-a3b-compact',
        messages: [{ role: 'user', content: 'hi' }],
        numCtx: 16384,
      }),
      (error: unknown) => error instanceof OllamaError && !error.message.includes('private'),
    );
  }
});

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

void test('ollamaChatStream: reads NDJSON split across reads and UTF-8 bytes in order', async () => {
  const encoder = new TextEncoder();
  const fullPayload = [
    JSON.stringify({ message: { role: 'assistant', content: 'Ciao ' }, done: false }),
    JSON.stringify({ message: { role: 'assistant', content: 'perché ' }, done: false }),
    JSON.stringify({ message: { role: 'assistant', content: 'funziona.' }, done: false }),
    JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 55 }),
    '',
  ].join('\n');
  const raw = encoder.encode(fullPayload);
  // Split right inside the 2-byte UTF-8 sequence of 'é' and across JSON boundaries.
  const accentOffset = fullPayload.indexOf('é');
  const splitA = encoder.encode(fullPayload.slice(0, accentOffset)).length + 1;
  const splitB = splitA + 23;
  const parts = [raw.slice(0, splitA), raw.slice(splitA, splitB), raw.slice(splitB)];

  let requestBody: unknown;
  const chunks: string[] = [];
  const res = await ollamaChatStream(
    async (_url, init) => {
      requestBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      return new Response(streamFromChunks(parts), {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      });
    },
    {
      model: 'qwen3.5:27b',
      messages: [{ role: 'user', content: 'hi' }],
      numCtx: 16384,
      onChunk: (chunk) => chunks.push(chunk),
    },
  );

  assert.equal(
    typeof requestBody === 'object' && requestBody !== null && 'stream' in requestBody && requestBody.stream,
    true,
  );
  assert.deepEqual(chunks, ['Ciao ', 'perché ', 'funziona.']);
  assert.equal(res.text, chunks.join(''));
  assert.equal(res.promptEvalCount, 55);
  assert.deepEqual(res.calls, []);
});

void test('ollamaChatStream strata: parses SSE with keep-alive, CRLF, split chunks, empty choices usage, and [DONE]', async () => {
  const encoder = new TextEncoder();
  const sseText = [
    ': keep-alive',
    '',
    'data: {"choices":[{"delta":{"content":"Prima "}}]}',
    '',
    'data: {"choices":[{"delta":{"content":null}}]}',
    '',
    'data: {"choices":[{"delta":{"content":"parte"}}]}',
    '',
    'data: {"choices":[{"delta":{}}],"timings":{"prompt_n":71}}',
    '',
    'data: {"choices":[],"usage":{"prompt_tokens":84}}',
    '',
    'data: [DONE]',
    '',
  ].join('\r\n');
  const splitA = 19;
  const splitB = sseText.indexOf('"parte"') + 3;
  const parts = [
    encoder.encode(sseText.slice(0, splitA)),
    encoder.encode(sseText.slice(splitA, splitB)),
    encoder.encode(sseText.slice(splitB)),
  ];

  let seenUrl: unknown;
  let requestBody: unknown;
  const chunks: string[] = [];
  const res = await ollamaChatStream(
    async (url, init) => {
      seenUrl = url;
      requestBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      return new Response(streamFromChunks(parts), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    {
      model: 'strata:qwen4-35b-a3b-compact',
      messages: [{ role: 'user', content: 'hi' }],
      numCtx: 16384,
      onChunk: (chunk) => chunks.push(chunk),
    },
  );

  assert.equal(seenUrl, strataUrl);
  assert.equal(
    typeof requestBody === 'object' && requestBody !== null && 'stream' in requestBody && requestBody.stream,
    true,
  );
  assert.deepEqual(chunks, ['Prima ', 'parte']);
  assert.equal(res.text, chunks.join(''));
  assert.equal(res.promptEvalCount, 84);
});

void test('ollamaChatStream: masks transport, HTTP, and parse errors', async () => {
  const encoder = new TextEncoder();
  for (const fetcher of [
    async () => new Response('private upstream failure', { status: 502 }),
    async () => new Response(streamFromChunks([encoder.encode('{not-json\n')]), { status: 200 }),
  ]) {
    await assert.rejects(
      ollamaChatStream(fetcher, {
        model: 'qwen3.5:27b',
        messages: [{ role: 'user', content: 'hi' }],
        numCtx: 16384,
      }),
      (error: unknown) => error instanceof OllamaError && !error.message.includes('private'),
    );
  }
});

void test('strata: sends tool_choice required when requested', async () => {
  let seenBody: unknown;
  const fetcher: typeof fetch = async (_url, init) => {
    seenBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
    return Response.json({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [{ function: { name: 'hub_answer', arguments: '{"text":"Nessun impegno."}' } }],
          },
        },
      ],
      usage: { prompt_tokens: 42 },
    });
  };
  const answer = await ollamaChat(fetcher, {
    model: 'strata:qwen4-35b-a3b-compact',
    messages: [{ role: 'user', content: 'Che ho domani?' }],
    tools: [
      { type: 'function', function: { name: 'hub_answer', description: 'Answer', parameters: { type: 'object' } } },
    ],
    toolChoice: 'required',
    numCtx: 16384,
  });
  assert.equal(
    typeof seenBody === 'object' && seenBody !== null && 'tool_choice' in seenBody && seenBody.tool_choice,
    'required',
  );
  assert.equal(answer.calls[0]?.function.name, 'hub_answer');
});

void test('local: and strata: both reach the loopback engine; reasoning is none unless the caller asks (plan 216)', async () => {
  const seen: Array<{ url: string; model?: string; reasoning_effort?: string; stream?: boolean }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    seen.push({
      url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      ...JSON.parse(typeof init?.body === 'string' ? init.body : '{}'),
    });
    if (seen.at(-1)?.stream) return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  };
  const messages = [{ role: 'user' as const, content: 'ciao' }];
  await ollamaChat(fetcher, { model: 'local:qwen4', messages, numCtx: 16384 });
  await ollamaChat(fetcher, { model: 'strata:qwen4', messages, numCtx: 16384, reasoningEffort: 'high' });
  await ollamaChatStream(fetcher, { model: 'local:qwen4', messages, numCtx: 16384, reasoningEffort: 'low' });
  assert.deepEqual(
    seen.map(({ url, model, reasoning_effort }) => [url, model, reasoning_effort]),
    [
      [strataUrl, 'qwen4', 'none'],
      [strataUrl, 'qwen4', 'high'],
      [strataUrl, 'qwen4', 'low'],
    ],
  );
  assert.equal(localModelName('gemma4:12b'), undefined);
});

void test('cloudChat captures up to 200 chars of error detail, scrubs apiKey, and keeps error.message generic', async () => {
  const apiKey = 'nvapi-secret-key-123';
  const longMessage = `Rate limit for ${apiKey}: ${'x'.repeat(260)}`;
  await assert.rejects(
    cloudChat(
      async () => new Response(JSON.stringify({ error: { message: longMessage } }), { status: 429 }),
      { model: 'qwen', messages: [{ role: 'user', content: 'ciao' }], numCtx: 4096 },
      { url: 'https://cloud.test/v1', apiKey },
    ),
    (error: unknown) => {
      assert.ok(error instanceof OllamaError);
      assert.equal(error.status, 429);
      assert.equal(error.message, 'Ollama request failed');
      assert.ok(error.detail !== undefined);
      assert.equal(error.detail.length, 200);
      assert.equal(error.detail.includes(apiKey), false);
      assert.equal(error.detail.startsWith('Rate limit for [redacted]: '), true);
      return true;
    },
  );
});
