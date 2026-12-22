import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDeviceSockets } from '../../core/auth.ts';
import { createCapabilityRegistry, LlmUnavailableError, type LlmCapability } from '../../core/capabilities.ts';
import { configSchema } from '../../core/config.ts';
import { coreConfigSchema } from '../../core/config-schema.ts';
import { streamSpawn } from '../../core/exec.ts';
import { createFiles } from '../../core/files.ts';
import { createFocusHistory } from '../../core/focus-history.ts';
import { createJobRunner } from '../../core/jobs.ts';
import { createLlmGate } from '../../core/llm-gate.ts';
import { localUrl } from '../../core/llm-http.ts';
import { openDb } from '../../db/index.ts';
import { router } from '../../core/trpc.ts';
import { buildServer } from '../../server.ts';
import { iaModule } from './module.ts';
import { activeCloud, createIaService } from './service.ts';

const CLOUD_URL = 'https://cloud.test/v1';
const SECRET_KEY = 'sk-ia-secret-never-exposed'; // guard-private: allow synthetic test token

function makeConfig(overrides?: {
  model?: string;
  cloudUrl?: string;
  cloudKey?: string;
  cloudModel?: string;
  perMinute?: number;
  active?: string;
  reasoning?: 'default' | 'none' | 'low' | 'medium' | 'high';
}) {
  const base = coreConfigSchema.parse({}).assistant;
  return {
    ...base,
    model: overrides?.model ?? 'local:local-model',
    cloud: {
      ...base.cloud,
      active: overrides?.active ?? 'primary',
      profiles: [
        {
          id: 'primary',
          name: 'Primary',
          url: overrides?.cloudUrl ?? CLOUD_URL,
          apiKey: overrides?.cloudKey ?? SECRET_KEY,
          model: overrides?.cloudModel ?? 'cloud-qwen',
          perMinute: overrides?.perMinute ?? 30,
          reasoning: overrides?.reasoning ?? 'default',
        },
      ],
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
      assert.equal(url, localUrl);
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
      model: 'local:local-model',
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
      if (url === localUrl) throw new Error('ECONNREFUSED');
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

void test('cloud-first: an error event switches lane only before any text was emitted', async () => {
  let cloudBody = '';
  let localHits = 0;
  const service = createIaService({
    config: makeConfig(),
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(CLOUD_URL)) {
        return new Response(cloudBody, { headers: { 'content-type': 'text/event-stream' } });
      }
      localHits += 1;
      return openAiSse(['locale']);
    },
  });
  const chunks: string[] = [];
  const ask = () =>
    service.capability.chatStream(
      { messages: [{ role: 'user', content: '1' }], onChunk: (c) => chunks.push(c) },
      { feature: 'assistant', lane: 'cloud-first' },
    );
  const failure = 'data: {"error":{"message":"overload"}}\n\n';

  cloudBody = failure;
  const answer = await ask();
  assert.deepEqual(
    { text: answer.text, lane: answer.lane, chunks },
    { text: 'locale', lane: 'local', chunks: ['locale'] },
  );

  chunks.length = 0;
  cloudBody = `data: {"choices":[{"delta":{"content":"ciao"}}]}\n\n${failure}`;
  await assert.rejects(ask());
  assert.deepEqual({ chunks, localHits }, { chunks: ['ciao'], localHits: 1 });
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
    desktopNotify: () => false,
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

void test('activeCloud resolves active profile or undefined and lanes().cloud follows it', () => {
  const cfg = makeConfig();
  assert.equal(activeCloud(cfg)?.id, 'primary');
  assert.equal(activeCloud({ ...cfg, cloud: { ...cfg.cloud, active: '' } }), undefined);
  assert.equal(activeCloud({ ...cfg, cloud: { ...cfg.cloud, active: 'missing' } }), undefined);

  const emptyActive = createIaService({
    config: makeConfig({ active: '' }),
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async () => openAiReply('ok'),
  });
  assert.deepEqual(emptyActive.capability.lanes(), { local: true, cloud: false });

  const unknownActive = createIaService({
    config: makeConfig({ active: 'missing' }),
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async () => openAiReply('ok'),
  });
  assert.deepEqual(unknownActive.capability.lanes(), { local: true, cloud: false });

  const missingModel = createIaService({
    config: makeConfig({ cloudModel: '' }),
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async () => openAiReply('ok'),
  });
  assert.deepEqual(missingModel.capability.lanes(), { local: true, cloud: false });
});

void test('local-first reads config once per request and keeps profile A on fallback if active changes mid-flight', async () => {
  const twoProfiles = (active: 'alpha' | 'beta') =>
    coreConfigSchema.shape.assistant.parse({
      enabled: true,
      model: 'local:model-a',
      numCtx: 16384,
      parallel: 1,
      cloud: {
        mode: 'fallback',
        active,
        profiles: [
          {
            id: 'alpha',
            name: 'Alpha',
            url: 'https://alpha.test/v1',
            apiKey: 'sk-alpha',
            model: 'model-alpha',
            reasoning: 'low',
            perMinute: 30,
          },
          {
            id: 'beta',
            name: 'Beta',
            url: 'https://beta.test/v1',
            apiKey: 'sk-beta',
            model: 'model-beta',
            reasoning: 'high',
            perMinute: 30,
          },
        ],
      },
    });

  let current = twoProfiles('alpha');
  let configReads = 0;
  const cloudRequests: Array<{ url: string; auth: string | null; model: unknown; reasoning: unknown }> = [];
  const service = createIaService({
    config: () => {
      configReads += 1;
      return current;
    },
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === localUrl) {
        current = twoProfiles('beta');
        throw new Error('local down mid-request');
      }
      const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      const headers = new Headers(init?.headers);
      cloudRequests.push({
        url,
        auth: headers.get('authorization'),
        model: parsed.model,
        reasoning: parsed.reasoning_effort,
      });
      return url.includes('/chat/completions') && parsed.stream ? openAiSse(['from-alpha']) : openAiReply('from-alpha');
    },
  });

  configReads = 0;
  const chatRes = await service.capability.chat(
    { messages: [{ role: 'user', content: 'hi' }] },
    { feature: 'brief', lane: 'local-first', reasoningEffort: 'high' },
  );
  assert.equal(configReads, 1);
  assert.equal(chatRes.model, 'model-alpha');
  assert.deepEqual(cloudRequests[0], {
    url: 'https://alpha.test/v1/chat/completions',
    auth: 'Bearer sk-alpha',
    model: 'model-alpha',
    reasoning: 'low',
  });

  current = twoProfiles('alpha');
  configReads = 0;
  const streamRes = await service.capability.chatStream(
    { messages: [{ role: 'user', content: 'hi' }], onChunk() {} },
    { feature: 'brief', lane: 'local-first', reasoningEffort: 'high' },
  );
  assert.equal(configReads, 1);
  assert.equal(streamRes.model, 'model-alpha');
  assert.deepEqual(cloudRequests[1], {
    url: 'https://alpha.test/v1/chat/completions',
    auth: 'Bearer sk-alpha',
    model: 'model-alpha',
    reasoning: 'low',
  });
});

void test('cloud profile reasoning default omits reasoning_effort and explicit overrides caller option', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const cfgDefault = coreConfigSchema.shape.assistant.parse({
    enabled: true,
    model: 'local:model-a',
    numCtx: 16384,
    parallel: 1,
    cloud: {
      mode: 'preferred',
      active: 'custom',
      profiles: [
        {
          id: 'custom',
          name: 'Custom',
          url: CLOUD_URL,
          apiKey: SECRET_KEY,
          model: 'cloud-m',
          reasoning: 'default',
          perMinute: 30,
        },
      ],
    },
  });

  const service = createIaService({
    config: cfgDefault,
    gate: createLlmGate(),
    log: { warn() {} },
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
      return openAiReply('ok');
    },
  });

  await service.capability.chat(
    { messages: [{ role: 'user', content: 'hi' }] },
    { feature: 'brief', lane: 'cloud', reasoningEffort: 'high' },
  );
  assert.equal(Object.hasOwn(bodies[0] ?? {}, 'reasoning_effort'), false);
});

void test('saving cloud.active and profile edits applies immediately to the next llm call with no restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-ia-live-switch-'));
  const configPath = join(dir, 'config.json');
  const initialProfiles = [
    {
      id: 'alpha',
      name: 'Alpha',
      url: 'https://alpha.test/v1',
      apiKey: 'sk-alpha-live',
      model: 'alpha-1',
      reasoning: 'low' as const,
      perMinute: 30,
    },
    {
      id: 'beta',
      name: 'Beta',
      url: 'https://beta.test/v1',
      apiKey: 'sk-beta-live',
      model: 'beta-1',
      reasoning: 'medium' as const,
      perMinute: 25,
    },
  ];
  const initialJson = {
    assistant: {
      enabled: true,
      model: 'local:m',
      numCtx: 8192,
      parallel: 1,
      cloud: { mode: 'preferred' as const, active: 'alpha', profiles: initialProfiles },
    },
  };
  await writeFile(configPath, JSON.stringify(initialJson, null, 2));

  let restarts = 0;
  let llm: LlmCapability | undefined;
  const requests: Array<{ url: string; auth: string | null; model: unknown; reasoning: unknown }> = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse(initialJson),
    moduleRoots: [],
    exampleModules: false,
    isLoopback: () => true,
    settings: {
      configPath,
      onRestart: () => {
        restarts += 1;
      },
    },
    deps: {
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        requests.push({
          url,
          auth: new Headers(init?.headers).get('authorization'),
          model: body.model,
          reasoning: body.reasoning_effort,
        });
        return openAiReply(`reply:${String(body.model)}`);
      },
      testModules: [
        {
          name: 'llmProbe',
          runsOn: 'any',
          create({ capabilities }) {
            llm = capabilities.get('llm');
            return { router: router({}) };
          },
        },
      ],
    },
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  await app.ready();
  assert.ok(llm);

  const first = await llm.chat({ messages: [{ role: 'user', content: 'one' }] }, { feature: 'test', lane: 'cloud' });
  assert.equal(first.text, 'reply:alpha-1');
  assert.deepEqual(requests[0], {
    url: 'https://alpha.test/v1/chat/completions',
    auth: 'Bearer sk-alpha-live',
    model: 'alpha-1',
    reasoning: 'low',
  });

  // Switch active profile to beta (without re-sending apiKeys); must not ask for restart.
  const switchRes = await app.inject({
    method: 'POST',
    url: '/trpc/settings.save',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({
      module: 'ia',
      value: {
        model: 'local:m',
        numCtx: 8192,
        parallel: 1,
        cloud: {
          mode: 'preferred',
          active: 'beta',
          profiles: initialProfiles.map(({ apiKey: _k, ...rest }) => rest),
        },
      },
    }),
  });
  assert.equal(switchRes.statusCode, 200);
  assert.deepEqual(switchRes.json().result.data, { ok: true, restarting: false });
  assert.equal(restarts, 0);

  const second = await llm.chat({ messages: [{ role: 'user', content: 'two' }] }, { feature: 'test', lane: 'cloud' });
  assert.equal(second.text, 'reply:beta-1');
  assert.deepEqual(requests[1], {
    url: 'https://beta.test/v1/chat/completions',
    auth: 'Bearer sk-beta-live',
    model: 'beta-1',
    reasoning: 'medium',
  });

  // Edit beta's model and reasoning to 'default' (which omits reasoning_effort); applies immediately too.
  const editRes = await app.inject({
    method: 'POST',
    url: '/trpc/settings.save',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({
      module: 'ia',
      value: {
        model: 'local:m',
        numCtx: 8192,
        parallel: 1,
        cloud: {
          mode: 'preferred',
          active: 'beta',
          profiles: initialProfiles.map(({ apiKey: _k, ...rest }) =>
            rest.id === 'beta' ? { ...rest, model: 'beta-2', reasoning: 'default' } : rest,
          ),
        },
      },
    }),
  });
  assert.equal(editRes.statusCode, 200);
  assert.deepEqual(editRes.json().result.data, { ok: true, restarting: false });
  assert.equal(restarts, 0);

  const third = await llm.chat({ messages: [{ role: 'user', content: 'three' }] }, { feature: 'test', lane: 'cloud' });
  assert.equal(third.text, 'reply:beta-2');
  assert.equal(requests[2]?.model, 'beta-2');
  assert.equal(requests[2]?.auth, 'Bearer sk-beta-live');
  assert.equal(requests[2]?.reasoning, undefined);
});

void test('a final provider failure logs one ia.failed with feature, kind and status, never the body', async () => {
  const warnings: unknown[] = [];
  const service = createIaService({
    config: makeConfig({}),
    gate: createLlmGate(),
    log: {
      warn(obj: unknown) {
        warnings.push(obj);
      },
    },
    fetch: async () => new Response('private provider payload', { status: 500 }),
  });
  await assert.rejects(
    service.capability.chat(
      { messages: [{ role: 'user', content: 'uno' }] },
      { feature: 'test.failure', lane: 'local' },
    ),
  );
  const failed = warnings.filter(
    (item) => typeof item === 'object' && item !== null && 'event' in item && item.event === 'ia.failed',
  );
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0], {
    event: 'ia.failed',
    feature: 'test.failure',
    lane: 'local',
    errorName: 'LlmHttpError',
    kind: 'http',
    status: 500,
  });
  assert.equal(JSON.stringify(warnings).includes('private provider payload'), false);
});
