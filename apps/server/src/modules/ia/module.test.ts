import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDeviceSockets } from '../../core/auth.ts';
import { createCapabilityRegistry, LlmUnavailableError } from '../../core/capabilities.ts';
import { coreConfigSchema } from '../../core/config-schema.ts';
import { streamSpawn } from '../../core/exec.ts';
import { createFiles } from '../../core/files.ts';
import { createFocusHistory } from '../../core/focus-history.ts';
import { createJobRunner } from '../../core/jobs.ts';
import { createLlmGate } from '../../core/llm-gate.ts';
import { strataUrl } from '../../core/llm-http.ts';
import { openDb } from '../../db/index.ts';
import { iaModule } from './module.ts';
import { createIaService } from './service.ts';

const CLOUD_URL = 'https://cloud.test/v1';
const SECRET_KEY = 'sk-ia-secret-never-exposed'; // guard-private: allow synthetic test token

function makeConfig(overrides?: {
  model?: string;
  cloudUrl?: string;
  cloudKey?: string;
  cloudModel?: string;
  perMinute?: number;
}) {
  const base = coreConfigSchema.parse({}).assistant;
  return {
    ...base,
    model: overrides?.model ?? 'strata:local-model',
    cloud: {
      ...base.cloud,
      url: overrides?.cloudUrl ?? CLOUD_URL,
      apiKey: overrides?.cloudKey ?? SECRET_KEY,
      model: overrides?.cloudModel ?? 'cloud-qwen',
      perMinute: overrides?.perMinute ?? 30,
    },
  };
}

function openAiReply(content: string) {
  return Response.json({
    usage: { prompt_tokens: 42 },
    choices: [{ message: { content } }],
  });
}

function openAiSse(chunks: string[]) {
  const body =
    chunks.map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`).join('') +
    'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

void test('cloud-first over cap goes local and reports lane and model', async () => {
  let cloudHits = 0;
  let localHits = 0;
  const warnings: unknown[] = [];
  const service = createIaService({
    config: makeConfig({ perMinute: 1 }),
    gate: createLlmGate(),
    log: {
      warn(obj: unknown) {
        warnings.push(obj);
      },
    },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(CLOUD_URL)) {
        cloudHits += 1;
        return openAiReply('from-cloud');
      }
      assert.equal(url, strataUrl);
      localHits += 1;
      return openAiReply('from-local');
    },
  });

  const first = await service.capability.chat(
    { messages: [{ role: 'user', content: 'uno' }] },
    { feature: 'test.a', lane: 'cloud-first' },
  );
  assert.deepEqual(
    { text: first.text, lane: first.lane, model: first.model },
    {
      text: 'from-cloud',
      lane: 'cloud',
      model: 'cloud-qwen',
    },
  );

  const second = await service.capability.chat(
    { messages: [{ role: 'user', content: 'due' }] },
    { feature: 'test.b', lane: 'cloud-first' },
  );
  assert.deepEqual(
    { text: second.text, lane: second.lane, model: second.model },
    {
      text: 'from-local',
      lane: 'local',
      model: 'strata:local-model',
    },
  );
  assert.deepEqual({ cloudHits, localHits }, { cloudHits: 1, localHits: 1 });
  assert.deepEqual(warnings[0], {
    event: 'ia.fallback',
    feature: 'test.b',
    from: 'cloud',
    to: 'local',
    kind: 'limit',
  });
  assert.equal(JSON.stringify(warnings).includes(SECRET_KEY), false);
  assert.equal(JSON.stringify(warnings).includes(CLOUD_URL), false);
});

void test('cloud-first on 429 falls back to local and pauses the shared limiter', async () => {
  let cloudHits = 0;
  let localHits = 0;
  let now = 1_000_000;
  const service = createIaService({
    config: makeConfig({ perMinute: 10 }),
    gate: createLlmGate(),
    now: () => now,
    log: { warn() {} },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(CLOUD_URL)) {
        cloudHits += 1;
        return new Response('rate limited', { status: 429 });
      }
      localHits += 1;
      return openAiReply('local-after-429');
    },
  });

  const first = await service.capability.chat(
    { messages: [{ role: 'user', content: 'a' }] },
    { feature: 'brief', lane: 'cloud-first' },
  );
  assert.equal(first.lane, 'local');
  assert.equal(service.status().cloud.pausedUntil, now + 60_000);

  // While paused, a second cloud-first call falls back immediately without touching the cloud endpoint again.
  now += 5_000;
  const second = await service.capability.chat(
    { messages: [{ role: 'user', content: 'b' }] },
    { feature: 'extraction', lane: 'cloud-first' },
  );
  assert.equal(second.lane, 'local');
  assert.deepEqual({ cloudHits, localHits }, { cloudHits: 1, localHits: 2 });
});

void test('local-first falls back to cloud when local engine is down', async () => {
  const service = createIaService({
    config: makeConfig(),
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === strataUrl) throw new Error('ECONNREFUSED');
      return openAiReply('cloud-rescue');
    },
  });

  const res = await service.capability.chat(
    { messages: [{ role: 'user', content: 'ciao' }] },
    { feature: 'brief', lane: 'local-first' },
  );
  assert.deepEqual(
    { text: res.text, lane: res.lane, model: res.model },
    {
      text: 'cloud-rescue',
      lane: 'cloud',
      model: 'cloud-qwen',
    },
  );
});

void test('forced lane never falls back and missing lane throws LlmUnavailableError', async () => {
  let localHits = 0;
  let cloudHits = 0;
  const service = createIaService({
    config: makeConfig(),
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(CLOUD_URL)) {
        cloudHits += 1;
        return new Response('boom', { status: 500 });
      }
      localHits += 1;
      return new Response('down', { status: 503 });
    },
  });

  await assert.rejects(
    service.capability.chat({ messages: [{ role: 'user', content: 'x' }] }, { feature: 'assistant', lane: 'cloud' }),
  );
  assert.deepEqual({ cloudHits, localHits }, { cloudHits: 1, localHits: 0 });

  await assert.rejects(
    service.capability.chat({ messages: [{ role: 'user', content: 'y' }] }, { feature: 'assistant', lane: 'local' }),
  );
  assert.deepEqual({ cloudHits, localHits }, { cloudHits: 1, localHits: 1 });

  const noCloud = createIaService({
    config: makeConfig({ cloudUrl: '', cloudKey: '', cloudModel: '' }),
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async () => openAiReply('ok'),
  });
  assert.deepEqual(noCloud.capability.lanes(), { local: true, cloud: false });
  await assert.rejects(
    noCloud.capability.chat({ messages: [{ role: 'user', content: 'z' }] }, { feature: 'test', lane: 'cloud' }),
    (error: unknown) => error instanceof LlmUnavailableError && error.lane === 'cloud',
  );

  const empty = createIaService({
    config: makeConfig({ model: '', cloudUrl: '', cloudKey: '', cloudModel: '' }),
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async () => openAiReply('ok'),
  });
  await assert.rejects(
    empty.capability.chat({ messages: [{ role: 'user', content: 'z' }] }, { feature: 'test', lane: 'local-first' }),
    (error: unknown) => error instanceof LlmUnavailableError,
  );
});

void test('chatStream streams cloud SSE and falls back to local on cloud-first error', async () => {
  const chunks: string[] = [];
  const service = createIaService({
    config: makeConfig({ perMinute: 1 }),
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(CLOUD_URL)) return openAiSse(['ciao ', 'cloud']);
      return openAiSse(['ciao ', 'locale']);
    },
  });

  const first = await service.capability.chatStream(
    { messages: [{ role: 'user', content: '1' }], onChunk: (c) => chunks.push(c) },
    { feature: 'assistant', lane: 'cloud-first' },
  );
  assert.deepEqual(
    { text: first.text, lane: first.lane, chunks },
    {
      text: 'ciao cloud',
      lane: 'cloud',
      chunks: ['ciao ', 'cloud'],
    },
  );

  const secondChunks: string[] = [];
  const second = await service.capability.chatStream(
    { messages: [{ role: 'user', content: '2' }], onChunk: (c) => secondChunks.push(c) },
    { feature: 'assistant', lane: 'cloud-first' },
  );
  assert.deepEqual(
    { text: second.text, lane: second.lane, chunks: secondChunks },
    {
      text: 'ciao locale',
      lane: 'local',
      chunks: ['ciao ', 'locale'],
    },
  );
});

void test('secondary node disables cloud lane even with key and logs one warning', async () => {
  const warnings: unknown[] = [];
  const service = createIaService({
    config: makeConfig(),
    role: 'secondary',
    gate: createLlmGate(),
    log: {
      warn(obj: unknown) {
        warnings.push(obj);
      },
    },
    fetch: async () => openAiReply('local'),
  });

  assert.deepEqual(service.capability.lanes(), { local: true, cloud: false });
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], { event: 'ia.cloud.secondary_ignored' });
  await assert.rejects(
    service.capability.chat({ messages: [{ role: 'user', content: 'x' }] }, { feature: 'test', lane: 'cloud' }),
    LlmUnavailableError,
  );
});

void test('N concurrent callers from different features never start more than perMinute cloud calls in 60 s', async () => {
  let cloudStarts = 0;
  let now = 5_000_000;
  const service = createIaService({
    config: makeConfig({ perMinute: 3 }),
    gate: createLlmGate(),
    now: () => now,
    log: { warn() {} },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(CLOUD_URL)) {
        cloudStarts += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return openAiReply('cloud');
      }
      return openAiReply('local');
    },
  });

  const features = ['assistant', 'brief', 'extraction', 'lavoro.parere', 'lavoro.mail', 'assistant', 'brief'];
  const results = await Promise.all(
    features.map((feature) =>
      service.capability.chat({ messages: [{ role: 'user', content: feature }] }, { feature, lane: 'cloud-first' }),
    ),
  );

  assert.equal(cloudStarts, 3);
  assert.equal(results.filter((r) => r.lane === 'cloud').length, 3);
  assert.equal(results.filter((r) => r.lane === 'local').length, features.length - 3);
  assert.equal(service.status().cloud.windowCount, 3);
  now += 61_000;
  assert.equal(service.status().cloud.windowCount, 0);
});

void test('iaModule registers llm capability and status never exposes url or apiKey', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const noop = () => {};
  const log = {
    level: 'silent',
    fatal: noop,
    error: noop,
    warn: noop,
    info: noop,
    debug: noop,
    trace: noop,
    silent: noop,
    child: () => log,
  };
  const capabilities = createCapabilityRegistry();
  const instance = iaModule.create({
    db,
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    fetch: async () => openAiReply('ok'),
    log,
    zones: new Set(),
    focusHistory: createFocusHistory(db),
    capabilities,
    llmConfig: makeConfig(),
    llmGate: createLlmGate(),
    nodeRole: 'standalone',
    config: undefined,
  });

  assert.equal(capabilities.has('llm'), true);
  assert.deepEqual(capabilities.get('llm')?.lanes(), { local: true, cloud: true });

  const caller = instance.router.createCaller({
    db,
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    jobs,
    config: coreConfigSchema.parse({}),
    files,
    client: { kind: 'loopback' },
    remoteAddress: '127.0.0.1',
    sockets: createDeviceSockets(),
    restart: () => false,
  });
  const status = await caller.status();
  assert.deepEqual(status.lanes, { local: true, cloud: true });
  assert.equal(status.cloud.perMinute, 30);
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes(SECRET_KEY), false);
  assert.equal(serialized.includes(CLOUD_URL), false);
});

void test('per-lane localTimeoutMs and cloudTimeoutMs override the lane defaults independently', async () => {
  let localTimeout: number | undefined;
  const rawGate = createLlmGate();
  const spyGate = Object.assign(
    <T>(
      cap: number,
      call: (signal: AbortSignal) => Promise<T>,
      options?: { minIntervalMs?: number; counted?: boolean; front?: boolean; timeoutMs?: number },
    ) => {
      localTimeout = options?.timeoutMs;
      return rawGate(cap, call, options);
    },
    { used: rawGate.used, setStore: rawGate.setStore, setConcurrency: rawGate.setConcurrency },
  );
  const service = createIaService({
    config: makeConfig(),
    gate: spyGate,
    log: { warn() {} },
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(CLOUD_URL)) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return openAiReply('from-local');
    },
  });

  const result = await service.capability.chat(
    { messages: [{ role: 'user', content: 'hi' }] },
    { feature: 'lavoro.parere', lane: 'cloud-first', cloudTimeoutMs: 25, localTimeoutMs: 240_000 },
  );
  assert.equal(result.lane, 'local');
  assert.equal(result.text, 'from-local');
  assert.equal(localTimeout, 240_000);
});
