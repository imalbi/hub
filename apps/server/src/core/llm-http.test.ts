import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import {
  cloudChat,
  cloudChatStream,
  LlmHttpError,
  localChat,
  localChatStream,
  localModelName,
  localModelsUrl,
  localUrl,
} from './llm-http.ts';

const jsonObjectSchema = z.record(z.string(), z.unknown());
const urlOf = (url: Parameters<typeof fetch>[0]) =>
  typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
const bodyOf = (init: RequestInit | undefined) =>
  jsonObjectSchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));

function chunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

void test('localModelName strips local: and returns bare model ids unchanged', () => {
  assert.equal(localModelName('gemma4:12b-it-qat'), 'gemma4:12b-it-qat');
  assert.equal(localModelName('local:qwen4-35b-a3b-compact'), 'qwen4-35b-a3b-compact');
  assert.equal(localModelName('strata:qwen4-35b-a3b-compact'), 'strata:qwen4-35b-a3b-compact');
});

void test('bare id and local: id both route to localUrl with OpenAI chat, tools, tool_call_id mapping, and json_schema', async () => {
  let seenUrl = '';
  let seenBody: Record<string, unknown> = {};
  const format = { type: 'object', properties: { bullets: { type: 'array' } }, required: ['bullets'] };
  const result = await localChat(
    async (url, init) => {
      seenUrl = urlOf(url);
      seenBody = bodyOf(init);
      return Response.json({
        usage: { prompt_tokens: 456 },
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_x',
                  type: 'function',
                  function: { name: 'audio_setVolume', arguments: '{"level":30}' },
                },
              ],
            },
          },
        ],
      });
    },
    {
      model: 'local:qwen4-35b-a3b',
      numCtx: 16384,
      format,
      messages: [
        { role: 'user', content: 'che volume c è?' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: 'audio_status', arguments: {} } }],
        },
        { role: 'tool', tool_name: 'audio_status', content: '{"volume":40}' },
      ],
      tools: [{ type: 'function', function: { name: 'audio_setVolume', description: 'Set volume', parameters: {} } }],
    },
  );
  assert.equal(seenUrl, localUrl);
  assert.equal(seenBody.model, 'qwen4-35b-a3b');
  assert.equal(seenBody.stream, false);
  assert.equal(seenBody.temperature, 0);
  assert.equal(seenBody.reasoning_effort, 'none');
  assert.deepEqual(seenBody.response_format, {
    type: 'json_schema',
    json_schema: { name: 'output', strict: true, schema: format },
  });
  assert.deepEqual(seenBody.messages, [
    { role: 'user', content: 'che volume c è?' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'audio_status', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_0', content: '{"volume":40}' },
  ]);
  assert.deepEqual(result, {
    text: '',
    calls: [{ function: { name: 'audio_setVolume', arguments: { level: 30 } } }],
    promptEvalCount: 456,
  });

  // Bare id (pre-step-228 config) hits the same local engine URL with the bare model name preserved.
  let bareUrl = '';
  let bareModel = '';
  await localChat(
    async (url, init) => {
      bareUrl = urlOf(url);
      const parsed = bodyOf(init);
      bareModel = typeof parsed.model === 'string' ? parsed.model : '';
      return Response.json({ usage: { prompt_tokens: 12 }, choices: [{ message: { content: 'ok' } }] });
    },
    { model: 'gemma4:12b-it-qat', numCtx: 8192, messages: [{ role: 'user', content: 'ciao' }] },
  );
  assert.equal(bareUrl, localUrl);
  assert.equal(bareModel, 'gemma4:12b-it-qat');
});

void test('provider errors never expose the provider response', async () => {
  await assert.rejects(
    localChat(async () => new Response('internal stack trace', { status: 500 }), {
      model: 'local:test',
      numCtx: 4096,
      messages: [{ role: 'user', content: 'test' }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof LlmHttpError);
      assert.equal(error.status, 500);
      assert.equal(error.message.includes('stack trace'), false);
      return true;
    },
  );
});

void test('empty messages checks /v1/models for warm load and masks errors', async () => {
  let seenUrl = '';
  const ok = await localChat(
    async (url) => {
      seenUrl = urlOf(url);
      return Response.json({ data: [{ id: 'qwen4-35b-a3b' }] });
    },
    { model: 'local:qwen4-35b-a3b', numCtx: 16384, messages: [] },
  );
  assert.equal(seenUrl, localModelsUrl);
  assert.deepEqual(ok, { text: '', calls: [], promptEvalCount: 0 });

  await assert.rejects(
    localChat(async () => new Response('down', { status: 503 }), {
      model: 'gemma4:12b-it-qat',
      numCtx: 16384,
      messages: [],
    }),
    (error: unknown) => error instanceof LlmHttpError && error.status === 503,
  );
});

void test('localChatStream parses SSE with keep-alive, CRLF, split chunks, empty choices usage, and [DONE]', async () => {
  const encoder = new TextEncoder();
  const payload = [
    ': keep-alive\r\n',
    'data: {"choices":[{"delta":{"role":"assistant"}}]}\r\n',
    '\r\n',
    'data: {"choices":[{"delta":{"content":"Ciao "}}]}\r\n',
    'data: {"choices":[{"delta":{"content":"è ora"}}]}\r\n',
    'data: {"choices":[],"usage":{"prompt_tokens":321}}\r\n',
    'data: [DONE]\r\n',
    'data: {"choices":[{"delta":{"content":"ignored"}}]}\r\n',
  ].join('');
  const bytes = encoder.encode(payload);
  const parts = [bytes.subarray(0, 48), bytes.subarray(48, 130), bytes.subarray(130)];
  let seenUrl = '';
  let seenBody: Record<string, unknown> = {};
  const chunks: string[] = [];

  const result = await localChatStream(
    async (url, init) => {
      seenUrl = urlOf(url);
      seenBody = bodyOf(init);
      return new Response(chunkedStream(parts), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    {
      model: 'local:qwen4-35b-a3b',
      numCtx: 16384,
      messages: [{ role: 'user', content: 'ciao' }],
      onChunk: (chunk) => chunks.push(chunk),
    },
  );

  assert.equal(seenUrl, localUrl);
  assert.equal(seenBody.stream, true);
  assert.deepEqual(seenBody.stream_options, { include_usage: true });
  assert.deepEqual(chunks, ['Ciao ', 'è ora']);
  assert.deepEqual(result, { text: 'Ciao è ora', calls: [], promptEvalCount: 321 });
});

void test('localChatStream masks transport, HTTP, and parse errors', async () => {
  await assert.rejects(
    localChatStream(
      async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8080');
      },
      { model: 'local:test', numCtx: 4096, messages: [{ role: 'user', content: 'ciao' }] },
    ),
    (error: unknown) =>
      error instanceof LlmHttpError && error.status === undefined && error.message === 'LLM request failed',
  );

  await assert.rejects(
    localChatStream(async () => new Response('secret provider stack', { status: 502 }), {
      model: 'local:test',
      numCtx: 4096,
      messages: [{ role: 'user', content: 'ciao' }],
    }),
    (error: unknown) => error instanceof LlmHttpError && error.status === 502 && !error.message.includes('secret'),
  );

  const encoder = new TextEncoder();
  await assert.rejects(
    localChatStream(async () => new Response(chunkedStream([encoder.encode('data: {not-json\n')]), { status: 200 }), {
      model: 'local:test',
      numCtx: 4096,
      messages: [{ role: 'user', content: 'ciao' }],
    }),
    (error: unknown) =>
      error instanceof LlmHttpError && error.status === undefined && error.message === 'LLM request failed',
  );
});

void test('localChat sends tool_choice required when requested', async () => {
  let seenBody: Record<string, unknown> = {};
  await localChat(
    async (_url, init) => {
      seenBody = bodyOf(init);
      return Response.json({
        usage: { prompt_tokens: 10 },
        choices: [
          {
            message: { content: null, tool_calls: [{ function: { name: 'hub_answer', arguments: '{"text":"ok"}' } }] },
          },
        ],
      });
    },
    {
      model: 'local:qwen4-35b-a3b',
      numCtx: 16384,
      messages: [{ role: 'user', content: 'ciao' }],
      tools: [{ type: 'function', function: { name: 'hub_answer', description: 'Answer', parameters: {} } }],
      toolChoice: 'required',
    },
  );
  assert.equal(seenBody.tool_choice, 'required');
});

void test('a local: id reaches the loopback engine; reasoning is none unless the caller asks (plan 216)', async () => {
  const seen: Array<{ url: string; model: unknown; reasoning: unknown }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    const body = bodyOf(init);
    seen.push({ url: urlOf(url), model: body.model, reasoning: body.reasoning_effort });
    return Response.json({ usage: { prompt_tokens: 12 }, choices: [{ message: { content: 'ok' } }] });
  };
  await localChat(fetcher, {
    model: 'local:qwen4-35b-a3b-compact',
    numCtx: 8192,
    messages: [{ role: 'user', content: 'hi' }],
  });
  await localChat(fetcher, {
    model: 'local:qwen4-35b-a3b-compact',
    numCtx: 8192,
    messages: [{ role: 'user', content: 'hi' }],
    reasoningEffort: 'low',
  });
  assert.deepEqual(seen, [
    { url: localUrl, model: 'qwen4-35b-a3b-compact', reasoning: 'none' },
    { url: localUrl, model: 'qwen4-35b-a3b-compact', reasoning: 'low' },
  ]);
});

void test('cloudChat captures up to 200 chars of error detail, scrubs apiKey, and keeps error.message generic', async () => {
  const secret = 'nvapi-secret-key-999';
  const longMessage = `Authorization failed for ${secret}: ${'x'.repeat(250)}`;
  await assert.rejects(
    cloudChat(
      async () => new Response(JSON.stringify({ error: { message: longMessage } }), { status: 401 }),
      { model: 'qwen', numCtx: 4096, messages: [{ role: 'user', content: 'hi' }] },
      { url: 'https://cloud.test/v1', apiKey: secret },
    ),
    (error: unknown) => {
      assert.ok(error instanceof LlmHttpError);
      assert.equal(error.status, 401);
      assert.equal(error.message, 'LLM request failed');
      assert.ok(error.detail);
      assert.equal(error.detail.includes(secret), false);
      assert.equal(error.detail.includes('[redacted]'), true);
      assert.ok(error.detail.length <= 200);
      return true;
    },
  );
});

void test('cloudChat defaults reasoning_effort to low and honours an explicit value', async () => {
  const seen: unknown[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    const body = bodyOf(init);
    seen.push(body.reasoning_effort);
    return Response.json({ usage: { prompt_tokens: 10 }, choices: [{ message: { content: 'ok' } }] });
  };
  const cloud = { url: 'https://cloud.test/v1', apiKey: 'sk-test' };
  await cloudChat(fetcher, { model: 'qwen', numCtx: 4096, messages: [{ role: 'user', content: '1' }] }, cloud);
  await cloudChat(
    fetcher,
    { model: 'qwen', numCtx: 4096, messages: [{ role: 'user', content: '2' }], reasoningEffort: 'high' },
    cloud,
  );
  await cloudChat(
    fetcher,
    { model: 'qwen', numCtx: 4096, messages: [{ role: 'user', content: '3' }], reasoningEffort: 'medium' },
    cloud,
  );
  await cloudChat(
    fetcher,
    { model: 'qwen', numCtx: 4096, messages: [{ role: 'user', content: '4' }], reasoningEffort: 'none' },
    cloud,
  );
  assert.deepEqual(seen, ['low', 'high', 'medium', 'none']);
});

void test('cloud.reasoning default omits reasoning_effort and explicit values override input.reasoningEffort', async () => {
  const seenBodies: Array<Record<string, unknown>> = [];
  const sseBody = () =>
    new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  const chatFetcher: typeof fetch = async (_url, init) => {
    seenBodies.push(bodyOf(init));
    return Response.json({ usage: { prompt_tokens: 10 }, choices: [{ message: { content: 'ok' } }] });
  };
  const streamFetcher: typeof fetch = async (_url, init) => {
    seenBodies.push(bodyOf(init));
    return sseBody();
  };

  await cloudChat(
    chatFetcher,
    { model: 'qwen', numCtx: 4096, messages: [{ role: 'user', content: '1' }], reasoningEffort: 'high' },
    { url: 'https://cloud.test/v1', apiKey: 'sk-test', reasoning: 'default' },
  );
  await cloudChat(
    chatFetcher,
    { model: 'qwen', numCtx: 4096, messages: [{ role: 'user', content: '2' }], reasoningEffort: 'high' },
    { url: 'https://cloud.test/v1', apiKey: 'sk-test', reasoning: 'low' },
  );
  await cloudChatStream(
    streamFetcher,
    { model: 'qwen', numCtx: 4096, messages: [{ role: 'user', content: '3' }], reasoningEffort: 'high' },
    { url: 'https://cloud.test/v1', apiKey: 'sk-test', reasoning: 'default' },
  );
  await cloudChatStream(
    streamFetcher,
    { model: 'qwen', numCtx: 4096, messages: [{ role: 'user', content: '4' }], reasoningEffort: 'high' },
    { url: 'https://cloud.test/v1', apiKey: 'sk-test', reasoning: 'medium' },
  );

  assert.equal(Object.hasOwn(seenBodies[0] ?? {}, 'reasoning_effort'), false);
  assert.equal(seenBodies[1]?.reasoning_effort, 'low');
  assert.equal(Object.hasOwn(seenBodies[2] ?? {}, 'reasoning_effort'), false);
  assert.equal(seenBodies[3]?.reasoning_effort, 'medium');
});

const sse = (...lines: string[]) =>
  new Response(chunkedStream([new TextEncoder().encode(lines.map((line) => `data: ${line}\n\n`).join(''))]), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
const PIECE = '{"choices":[{"delta":{"content":"Ciao"}}]}';
const STREAM_INPUT = { model: 'local:test', numCtx: 4096, messages: [{ role: 'user' as const, content: 'ciao' }] };

void test('an error event in the stream rejects, before or after some text (plan 255 S)', async () => {
  for (const lines of [
    ['{"error":{"message":"secret overload"}}'],
    [PIECE, '{"error":{"message":"secret overload"}}', '[DONE]'],
    [PIECE, '{"error":"secret overload"}'],
  ])
    await assert.rejects(
      localChatStream(async () => sse(...lines), STREAM_INPUT),
      (error: unknown) => error instanceof LlmHttpError && !error.message.includes('secret'),
      lines.join(' | '),
    );
  // Some providers send a null error next to a normal chunk.
  const fine = await localChatStream(
    async () => sse('{"error":null,"choices":[{"delta":{"content":"Ciao"}}]}', '[DONE]'),
    STREAM_INPUT,
  );
  assert.equal(fine.text, 'Ciao');
});

void test('a cloud stream error keeps the api key out of the error', async () => {
  await assert.rejects(
    cloudChatStream(async () => sse('{"error":{"message":"bad key sk-test-123"}}'), STREAM_INPUT, {
      url: 'https://cloud.example.com/v1',
      apiKey: 'sk-test-123',
    }),
    (error: unknown) =>
      error instanceof LlmHttpError && !error.message.includes('sk-test-123') && !error.detail?.includes('sk-test-123'),
  );
});

void test('a stream that ends without [DONE] still answers', async () => {
  assert.equal((await localChatStream(async () => sse(PIECE), STREAM_INPUT)).text, 'Ciao');
});

void test('an error in a plain JSON reply to a stream call rejects, with or without the content type', async () => {
  const body = JSON.stringify({ error: 'secret overload', choices: [{ message: { content: 'Ciao' } }] });
  for (const type of ['application/json', 'text/plain'])
    await assert.rejects(
      localChatStream(async () => new Response(body, { headers: { 'content-type': type } }), STREAM_INPUT),
      (error: unknown) => error instanceof LlmHttpError && !error.message.includes('secret'),
      type,
    );
});

void test('an error next to choices rejects a plain chat call too, and keeps the api key out', async () => {
  const reply = async () =>
    Response.json({ error: 'bad key sk-test-123', choices: [{ message: { content: 'Ciao' } }] });
  await assert.rejects(localChat(reply, STREAM_INPUT), LlmHttpError);
  await assert.rejects(
    cloudChat(reply, STREAM_INPUT, { url: 'https://cloud.example.com/v1', apiKey: 'sk-test-123' }),
    (error: unknown) => error instanceof LlmHttpError && error.detail === 'bad key [redacted]',
  );
});

const CLOUD = { url: 'https://cloud.example.com/v1', apiKey: 'sk-test-123' };
const toolPiece = (...calls: object[]) => JSON.stringify({ choices: [{ delta: { tool_calls: calls } }] });
const FINISHED = '{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}';
const TWO_CALLS = [
  toolPiece({ index: 0, id: 'a', function: { name: 'calendar_add', arguments: '' } }),
  toolPiece({ index: 1, id: 'b', function: { name: 'notes_add', arguments: '{"te' } }),
  toolPiece({ index: 0, function: { arguments: '{"title":"Den' } }),
  toolPiece({ index: 1, function: { arguments: 'xt":"latte"}' } }, { index: 0, function: { arguments: 'tista"}' } }),
];

void test('tool calls streamed in interleaved pieces are put together (plan 271)', async () => {
  for (const end of [[FINISHED, '[DONE]'], [FINISHED], ['[DONE]']]) {
    const result = await cloudChatStream(async () => sse(...TWO_CALLS, ...end), STREAM_INPUT, CLOUD);
    assert.deepEqual(result.calls, [
      { function: { name: 'calendar_add', arguments: { title: 'Dentista' } } },
      { function: { name: 'notes_add', arguments: { text: 'latte' } } },
    ]);
  }
  // Gemini sends whole calls, each with its own id and the same index.
  const sameIndex = await cloudChatStream(
    async () =>
      sse(
        toolPiece({ index: 0, id: 'a', function: { name: 'hue_on', arguments: '{}' } }),
        toolPiece({ index: 0, id: 'b', function: { name: 'hue_off', arguments: '' } }),
        '[DONE]',
      ),
    STREAM_INPUT,
    CLOUD,
  );
  assert.deepEqual(
    sameIndex.calls.map((call) => call.function.name),
    ['hue_on', 'hue_off'],
  );
});

void test('a stream cut half way never gives half the actions (plan 271)', async () => {
  // The first call is whole, the second one never came or stops mid-word.
  for (const lines of [[TWO_CALLS[0]?.replace('"arguments":""', '"arguments":"{}"') ?? ''], TWO_CALLS.slice(0, 3)])
    await assert.rejects(
      cloudChatStream(async () => sse(...lines), STREAM_INPUT, CLOUD),
      LlmHttpError,
    );
  await assert.rejects(
    cloudChat(async () => sse(PIECE), { ...STREAM_INPUT, onData() {} }, CLOUD),
    LlmHttpError,
    'a whole reply was asked: cut text is an error too',
  );
});

void test('cloudChat with onData streams, reports each data line and not the comments (plan 271)', async () => {
  let seen = 0;
  let body: Record<string, unknown> = {};
  const result = await cloudChat(
    async (_url, init) => {
      body = bodyOf(init);
      return new Response(`: keep-alive\n\ndata: ${PIECE}\n\n: keep-alive\n\ndata: ${FINISHED}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    { ...STREAM_INPUT, onData: () => (seen += 1) },
    CLOUD,
  );
  assert.equal(body.stream, true);
  assert.equal(result.text, 'Ciao');
  assert.equal(seen, 3);
});

void test(
  'with onData the answer is ready at [DONE] even if the provider keeps the connection open (plan 271)',
  { timeout: 2000 },
  async () => {
    const open = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${PIECE}\n\ndata: [DONE]\n\n`));
      },
    });
    const reply = async () => new Response(open, { headers: { 'content-type': 'text/event-stream' } });
    assert.equal((await cloudChatStream(reply, { ...STREAM_INPUT, onData() {} }, CLOUD)).text, 'Ciao');
  },
);
