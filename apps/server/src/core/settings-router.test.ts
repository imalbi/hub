import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { openDb } from '../db/index.ts';
import { publicModules } from '../modules.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { createDeviceSockets } from './auth.ts';
import { coreConfigSchema, iaSettingsSchema } from './config-schema.ts';
import { emptyConfig } from './config.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { createModuleStates } from './module-states.ts';
import { formSchema, getAt, isObject } from './settings-config.ts';
import { createSettingsRouter } from './settings-router.ts';

void test('agent settings save refuses an entire change containing a secret', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-agent-settings-'));
  const path = join(dir, 'config.json');
  const original = JSON.stringify({ modulesOff: ['example'], modules: { example: { name: 'before', secret: 'old' } } });
  await writeFile(path, original);
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const states = createModuleStates();
  states.set({
    name: 'example',
    kind: 'private',
    status: 'on',
    configPath: ['modules', 'example'],
    schema: z.object({ name: z.string(), secret: z.string().meta({ secret: true }) }),
  });
  const caller = createSettingsRouter({ states, configPath: path }).createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'agent', agentId: 1, name: 'Test' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });
  await assert.rejects(caller.save({ module: 'example', value: { name: 'after', secret: 'new' } }), /manual change/);
  assert.equal(await readFile(path, 'utf8'), original);
  const result = await caller.save({
    module: 'example',
    value: { name: 'after', secret: { set: true } },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).modules.example, { name: 'after', secret: 'old' });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).modulesOff, ['example']);
});

void test('a human-confirmed agent restore cannot change a manual host', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-agent-restore-'));
  const path = join(dir, 'config.json');
  const original = JSON.stringify({ server: { host: '127.0.0.1' } });
  await writeFile(path, original);
  await writeFile(`${path}.bak`, JSON.stringify({ server: { host: '0.0.0.0' } }));
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const caller = createSettingsRouter({ states: createModuleStates(), configPath: path }).createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'loopback' },
    agentRequest: true,
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });
  await assert.rejects(caller.restore({ confirmed: true }));
  assert.equal(await readFile(path, 'utf8'), original);
});

void test('core settings allow bounded agent edits and preserve omitted fields', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-core-settings-'));
  const path = join(dir, 'config.json');
  const initial = {
    server: { host: '127.0.0.1', allowedOrigins: ['https://example.test'], deviceTokenTtlDays: 30 },
    backup: { enabled: false, dir: '/tmp/hub-backups' },
    assistant: { enabled: true, model: 'chat-test', numCtx: 8192 },
    mcp: { enabled: true, client: 'codex' },
    modulesOff: ['example'],
    extra: { untouched: true },
  };
  await writeFile(path, JSON.stringify(initial));
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const settings = createSettingsRouter({ states: createModuleStates(), configPath: path });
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
  const agent = settings.createCaller({ ...context, client: { kind: 'agent', agentId: 1, name: 'Test' } });
  const core = await agent.core();
  const value = coreConfigSchema.parse(core.value);
  assert.equal(value.mcp.client, 'codex');
  assert.equal(isObject(core.value) && 'server' in core.value, false);
  assert.equal('server' in (core.schema.properties ?? {}), false);
  assert.equal(getAt(core.schema, ['properties', 'mcp', 'properties', 'enabled', 'manual']), true);
  assert.deepEqual(await agent.modules(), []);
  assert.equal(
    (await agent.saveCore({ jobs: { maxConcurrent: 3 }, assistant: { model: 'new-chat' }, backup: { enabled: true } }))
      .ok,
    true,
  );
  const saved = {
    ...initial,
    jobs: { maxConcurrent: 3 },
    assistant: { ...initial.assistant, model: 'new-chat' },
    backup: { ...initial.backup, enabled: true },
  };
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), saved);
  const confirmedAgent = settings.createCaller({ ...context, client: { kind: 'loopback' }, agentRequest: true });
  for (const caller of [agent, confirmedAgent]) {
    for (const patch of [{ backup: { dir: '/tmp/other-backups' } }, { mcp: { enabled: false } }]) {
      const before = await readFile(path, 'utf8');
      await assert.rejects(caller.saveCore(patch), /manual change/);
      assert.equal(await readFile(path, 'utf8'), before);
    }
  }
  await assert.rejects(agent.saveCore({ jobs: { maxConcurrent: 0 } }));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), saved);
  const human = settings.createCaller({ ...context, client: { kind: 'loopback' } });
  const input = { mcp: { enabled: false }, backup: { dir: '/tmp/manual-backups' } };
  assert.equal((await human.saveCore(input)).ok, true);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    ...saved,
    mcp: { ...saved.mcp, enabled: false },
    backup: { ...saved.backup, dir: '/tmp/manual-backups' },
  });
  assert.equal((await human.saveCore({ backup: { enabled: true } })).ok, true);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).backup, {
    enabled: true,
    dir: '/tmp/manual-backups',
  });
  assert.equal((await human.saveCore({ backup: { dir: '/tmp/moved-backups' } })).ok, true);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).backup, {
    enabled: true,
    dir: '/tmp/moved-backups',
  });
});

void test('IA settings edit assistant model/cloud keys while preserving assistant.enabled and hiding them from settings.core', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-ia-settings-'));
  const path = join(dir, 'config.json');
  const initial = {
    assistant: {
      enabled: true,
      model: 'local:old-model',
      numCtx: 8192,
      parallel: 1,
      cloud: {
        url: 'https://cloud.example/v1',
        apiKey: 'sk-ia-secret-value',
        model: 'cloud-a',
        mode: 'fallback',
        perMinute: 20,
      },
    },
  };
  await writeFile(path, JSON.stringify(initial));
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const states = createModuleStates();
  states.set({
    name: 'ia',
    kind: 'public',
    status: 'on',
    configPath: ['assistant'],
    schema: iaSettingsSchema,
  });
  const savedConfigs: Array<ReturnType<typeof coreConfigSchema.parse>> = [];
  const settings = createSettingsRouter({
    states,
    configPath: path,
    onCoreSaved: (saved) => savedConfigs.push(saved),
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
  const human = settings.createCaller({ ...context, client: { kind: 'loopback' } });
  const agent = settings.createCaller({ ...context, client: { kind: 'agent', agentId: 1, name: 'Test' } });

  // Sistema e agenti keeps only assistant.enabled; model/cloud moved to IA.
  const core = await human.core();
  assert.deepEqual(
    Object.keys(z.record(z.string(), z.unknown()).parse(getAt(core.schema, ['properties', 'assistant', 'properties']))),
    ['enabled'],
  );
  assert.deepEqual(getAt(core.value, ['assistant']), { enabled: true });

  // IA config redacts each profile apiKey and omits assistant.enabled.
  const ia = await human.config({ module: 'ia' });
  assert.equal(JSON.stringify(ia).includes('sk-ia-secret-value'), false);
  assert.deepEqual(ia.value, {
    model: 'local:old-model',
    numCtx: 8192,
    parallel: 1,
    cloud: {
      mode: 'fallback',
      active: 'default',
      profiles: [
        {
          id: 'default',
          name: 'Predefinito',
          url: 'https://cloud.example/v1',
          apiKey: { set: true },
          model: 'cloud-a',
          perMinute: 20,
          reasoning: 'low',
        },
        {
          id: 'nvidia',
          name: 'NVIDIA',
          url: 'https://integrate.api.nvidia.com/v1',
          model: '',
          perMinute: 30,
          reasoning: 'default',
        },
        {
          id: 'groq',
          name: 'Groq',
          url: 'https://api.groq.com/openai/v1',
          model: '',
          perMinute: 30,
          reasoning: 'default',
        },
        {
          id: 'gemini',
          name: 'Gemini',
          url: 'https://generativelanguage.googleapis.com/v1beta/openai/',
          model: '',
          perMinute: 30,
          reasoning: 'default',
        },
      ],
    },
  });

  // Agent cannot change profile url (manual: true), but can change non-manual fields like parallel/model.
  await assert.rejects(
    agent.save({
      module: 'ia',
      value: {
        model: 'local:new-model',
        numCtx: 16384,
        parallel: 2,
        cloud: {
          mode: 'fallback',
          active: 'default',
          profiles: [
            {
              id: 'default',
              name: 'Predefinito',
              url: 'https://other.example/v1',
              apiKey: { set: true },
              model: 'cloud-a',
              perMinute: 20,
              reasoning: 'low',
            },
          ],
        },
      },
    }),
    /manual change/,
  );

  // Saving IA settings preserves assistant.enabled and stored apiKey from legacy flat config, and triggers onCoreSaved.
  const saveRes = await human.save({
    module: 'ia',
    value: {
      model: 'local:new-model',
      numCtx: 16384,
      parallel: 2,
      cloud: {
        mode: 'preferred',
        active: 'default',
        profiles: [
          {
            id: 'default',
            name: 'Predefinito',
            url: 'https://cloud.example/v1',
            apiKey: { set: true },
            model: 'cloud-b',
            perMinute: 35,
            reasoning: 'low',
          },
        ],
      },
    },
  });
  assert.equal(saveRes.ok, true);
  assert.equal(savedConfigs.length, 1);
  assert.equal(savedConfigs[0]?.assistant.parallel, 2);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).assistant, {
    enabled: true,
    model: 'local:new-model',
    numCtx: 16384,
    parallel: 2,
    cloud: {
      mode: 'preferred',
      active: 'default',
      profiles: [
        {
          id: 'default',
          name: 'Predefinito',
          url: 'https://cloud.example/v1',
          apiKey: 'sk-ia-secret-value',
          model: 'cloud-b',
          perMinute: 35,
          reasoning: 'low',
        },
      ],
    },
  });
});

void test('IA settings preserve and replace apiKeys independently across multiple cloud profiles', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-ia-multi-profile-'));
  const path = join(dir, 'config.json');
  const nvidiaKey = 'sk-nvidia-secret-1'; // guard-private: allow synthetic test token
  const groqKey = 'sk-groq-secret-2'; // guard-private: allow synthetic test token
  const groqNewKey = 'sk-groq-secret-3'; // guard-private: allow synthetic test token
  await writeFile(
    path,
    JSON.stringify({
      assistant: {
        enabled: true,
        model: 'local:model',
        numCtx: 8192,
        parallel: 1,
        cloud: {
          mode: 'fallback',
          active: 'nvidia',
          profiles: [
            {
              id: 'nvidia',
              name: 'NVIDIA',
              url: 'https://integrate.api.nvidia.com/v1',
              apiKey: nvidiaKey,
              model: 'nv-model',
              perMinute: 30,
              reasoning: 'low',
            },
            {
              id: 'groq',
              name: 'Groq',
              url: 'https://api.groq.com/openai/v1',
              apiKey: groqKey,
              model: 'groq-model',
              perMinute: 20,
              reasoning: 'default',
            },
          ],
        },
      },
    }),
  );
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const states = createModuleStates();
  states.set({
    name: 'ia',
    kind: 'public',
    status: 'on',
    configPath: ['assistant'],
    schema: iaSettingsSchema,
  });
  const caller = createSettingsRouter({ states, configPath: path }).createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    remoteAddress: '',
    sockets: createDeviceSockets(),
    client: { kind: 'loopback' },
    restart: () => false,
  });

  // Reading config never exposes either stored key.
  const readRes = await caller.config({ module: 'ia' });
  const serializedRead = JSON.stringify(readRes);
  assert.equal(serializedRead.includes(nvidiaKey), false);
  assert.equal(serializedRead.includes(groqKey), false);

  // Saving without keys keeps both stored keys intact.
  const keptRes = await caller.save({
    module: 'ia',
    value: {
      model: 'local:model',
      numCtx: 8192,
      parallel: 1,
      cloud: {
        mode: 'fallback',
        active: 'nvidia',
        profiles: [
          {
            id: 'nvidia',
            name: 'NVIDIA',
            url: 'https://integrate.api.nvidia.com/v1',
            model: 'nv-model',
            perMinute: 30,
            reasoning: 'low',
          },
          {
            id: 'groq',
            name: 'Groq',
            url: 'https://api.groq.com/openai/v1',
            model: 'groq-model',
            perMinute: 20,
            reasoning: 'default',
          },
        ],
      },
    },
  });
  assert.equal(keptRes.ok, true);
  let stored = JSON.parse(await readFile(path, 'utf8')).assistant.cloud.profiles;
  assert.equal(stored[0].apiKey, nvidiaKey);
  assert.equal(stored[1].apiKey, groqKey);

  // Replacing only groq's key leaves nvidia's key unchanged.
  const replacedRes = await caller.save({
    module: 'ia',
    value: {
      model: 'local:model',
      numCtx: 8192,
      parallel: 1,
      cloud: {
        mode: 'fallback',
        active: 'groq',
        profiles: [
          {
            id: 'nvidia',
            name: 'NVIDIA',
            url: 'https://integrate.api.nvidia.com/v1',
            apiKey: { set: true },
            model: 'nv-model',
            perMinute: 30,
            reasoning: 'low',
          },
          {
            id: 'groq',
            name: 'Groq',
            url: 'https://api.groq.com/openai/v1',
            apiKey: groqNewKey,
            model: 'groq-model',
            perMinute: 20,
            reasoning: 'default',
          },
        ],
      },
    },
  });
  assert.equal(replacedRes.ok, true);
  stored = JSON.parse(await readFile(path, 'utf8')).assistant.cloud.profiles;
  assert.equal(stored[0].apiKey, nvidiaKey);
  assert.equal(stored[1].apiKey, groqNewKey);

  // Deleting nvidia while omitting groq's key preserves groq's key (never leaks nvidia's key).
  const deletedRes = await caller.save({
    module: 'ia',
    value: {
      model: 'local:model',
      numCtx: 8192,
      parallel: 1,
      cloud: {
        mode: 'fallback',
        active: 'groq',
        profiles: [
          {
            id: 'groq',
            name: 'Groq',
            url: 'https://api.groq.com/openai/v1',
            model: 'groq-model',
            perMinute: 20,
            reasoning: 'default',
          },
        ],
      },
    },
  });
  assert.equal(deletedRes.ok, true);
  stored = JSON.parse(await readFile(path, 'utf8')).assistant.cloud.profiles;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, 'groq');
  assert.equal(stored[0].apiKey, groqNewKey);
});

void test('an agent never reads the raw slice of a module without a schema', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-agent-raw-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ modules: { opaque: { token: 'not-for-agents' } } }));
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const states = createModuleStates();
  states.set({ name: 'opaque', kind: 'private', status: 'on', configPath: ['modules', 'opaque'], schema: undefined });
  const settings = createSettingsRouter({ states, configPath: path });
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
  const agent = settings.createCaller({ ...context, client: { kind: 'agent', agentId: 1, name: 'Test' } });
  assert.equal((await agent.config({ module: 'opaque' })).value, null);
  const human = settings.createCaller({ ...context, client: { kind: 'loopback' } });
  assert.deepEqual((await human.config({ module: 'opaque' })).value, { token: 'not-for-agents' });
});

void test('two concurrent saves both land and leave a valid file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-concurrent-settings-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ modules: {} }));
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const states = createModuleStates();
  for (const name of ['one', 'two'])
    states.set({
      name,
      kind: 'private',
      status: 'on',
      configPath: ['modules', name],
      schema: z.object({ label: z.string() }),
    });
  const caller = createSettingsRouter({ states, configPath: path }).createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'loopback' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });
  const results = await Promise.all([
    caller.save({ module: 'one', enabled: true, value: { label: 'a' } }),
    caller.save({ module: 'two', enabled: true, value: { label: 'b' } }),
  ]);
  assert.deepEqual(
    results.map((result) => result.ok),
    [true, true],
  );
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(saved.modules, { one: { label: 'a' }, two: { label: 'b' } });
  assert.deepEqual((await readdir(dir)).toSorted(), ['config.json', 'config.json.bak']);
});

void test('modules lists a setup note only while the module is on and its slice is missing; a throwing note is none', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-setup-note-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ place: { name: 'x' } }));
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const states = createModuleStates();
  const note = (config: unknown) => (config ? undefined : 'manca qualcosa');
  states.set({ name: 'missing', kind: 'public', status: 'on', configPath: ['missing'], setupNote: note });
  states.set({ name: 'place', kind: 'public', status: 'on', configPath: ['place'], setupNote: note });
  states.set({ name: 'plain', kind: 'public', status: 'on', configPath: ['plain'] });
  states.set({ name: 'off', kind: 'public', status: 'off', configPath: ['off'], setupNote: note });
  states.set({
    name: 'throws',
    kind: 'public',
    status: 'on',
    configPath: ['throws'],
    setupNote: () => {
      throw new Error('boom');
    },
  });
  const caller = createSettingsRouter({ states, configPath: path }).createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'loopback' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });
  const notes = Object.fromEntries((await caller.modules()).map(({ name, note }) => [name, note]));
  assert.deepEqual(notes, {
    missing: 'manca qualcosa',
    off: undefined,
    place: undefined,
    plain: undefined,
    throws: undefined,
  });
});

void test('agent settings save refuses changes to public command, path and URL fields while allowing labels', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-agent-manual-public-'));
  const path = join(dir, 'config.json');
  const initial = {
    system: {
      powerstatDir: '/var/lib/powerstat',
      monitors: [{ output: 'DP-1', label: 'Primary', command: '/usr/bin/monitor-toggle' }],
    },
    theme: { caelestiaScheme: '/var/tmp/scheme.json' },
    archive: { plansDir: '/var/tmp/plans', materialDirs: ['/var/tmp/materials'] },
    services: [{ name: 'Status', url: 'https://status.example.org' }],
  };
  const original = `${JSON.stringify(initial, null, 2)}\n`;
  await writeFile(path, original);
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });

  const states = createModuleStates();
  for (const mod of publicModules) {
    const schema = mod.settingsSchema ?? mod.config;
    if (schema) {
      states.set({
        name: mod.name,
        kind: 'public',
        status: 'on',
        configPath: [mod.name],
        schema,
      });
    }
  }
  states.set({ name: 'health', kind: 'public', status: 'on', configPath: ['health'], schema: undefined });

  states.set({
    name: 'archive',
    kind: 'private',
    status: 'on',
    configPath: ['archive'],
    schema: z.object({
      plansDir: z.string().meta({ manual: true }),
      materialDirs: z.array(z.string()).meta({ manual: true }),
    }),
  });

  states.set({
    name: 'services',
    kind: 'private',
    status: 'on',
    configPath: ['services'],
    schema: z.array(z.object({ name: z.string(), url: z.url().meta({ manual: true }) })),
  });

  const caller = createSettingsRouter({ states, configPath: path }).createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'agent', agentId: 1, name: 'Test' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });

  const refused: Array<{ module: string; value: Record<string, unknown> | unknown[] }> = [
    {
      module: 'system',
      value: {
        ...initial.system,
        monitors: [{ output: 'DP-1', label: 'Primary', command: '/usr/bin/poweroff' }],
      },
    },
    { module: 'system', value: { ...initial.system, monitors: [] } },
    { module: 'system', value: { ...initial.system, powerstatDir: '/etc' } },
    { module: 'theme', value: { caelestiaScheme: '/etc/shadow' } },
    { module: 'archive', value: { ...initial.archive, plansDir: '/tmp/other' } },
    { module: 'archive', value: { ...initial.archive, materialDirs: ['/tmp/other'] } },
    { module: 'services', value: [{ name: 'Status', url: 'https://127.0.0.1/admin' }] },
  ];

  for (const entry of refused) {
    await assert.rejects(
      caller.save({ module: entry.module, value: entry.value }),
      (error: unknown) => error instanceof Error && error.message.includes('manual change'),
      entry.module,
    );
    assert.equal(await readFile(path, 'utf8'), original);
  }

  // Non-manual fields in the same object (monitor label) remain writable by agents.
  const allowed = await caller.save({
    module: 'system',
    value: {
      ...initial.system,
      monitors: [{ output: 'DP-1', label: 'Desk Display', command: '/usr/bin/monitor-toggle' }],
    },
  });
  assert.equal(allowed.ok, true);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).system.monitors[0].label, 'Desk Display');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).modulesOff, undefined);
  assert.equal((await caller.save({ module: 'health' })).ok, true);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).modulesOff, undefined);
  const saved = await readFile(path, 'utf8');
  await assert.rejects(
    caller.save({ module: 'health', enabled: false }),
    (error: unknown) => error instanceof Error && error.message.includes('manual change'),
  );
  assert.equal(await readFile(path, 'utf8'), saved);
});

void test('every public and core config field matching command/path/host/url is marked manual', () => {
  const sensitiveName = /command|page|terminal|file|dir|dirs|scheme|host|url/i;
  // Core `files` is an object section wrapping only `maxUploadMb`, not a file path; `profiles` is a list of cloud profiles.
  const allowedNonManual = new Set(['core.files', 'core.assistant.cloud.profiles', 'public:ia.cloud.profiles']);
  const missing: string[] = [];

  function walk(scope: string, node: unknown, path: string[]) {
    if (!isObject(node)) return;
    const key = path.at(-1) ?? '';
    const fullPath = `${scope}.${path.join('.')}`;
    if (key && sensitiveName.test(key) && node.manual !== true && !allowedNonManual.has(fullPath)) {
      missing.push(fullPath);
    }
    for (const branchKey of ['anyOf', 'oneOf', 'allOf'] as const) {
      const branches = node[branchKey];
      if (Array.isArray(branches)) for (const branch of branches) walk(scope, branch, path);
    }
    if (isObject(node.properties)) {
      for (const [prop, child] of Object.entries(node.properties)) walk(scope, child, [...path, prop]);
    }
    if (node.items !== undefined) walk(scope, node.items, [...path, '[]']);
    if (isObject(node.additionalProperties)) walk(scope, node.additionalProperties, [...path, '*']);
  }

  walk('core', formSchema(coreConfigSchema), []);
  for (const mod of publicModules) {
    const schema = mod.settingsSchema ?? mod.config;
    if (schema) walk(`public:${mod.name}`, formSchema(schema), []);
  }

  assert.deepEqual(missing, []);
});

void test('IA settings include assistant.parallel and both ia save and saveCore persist it and notify onCoreSaved', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-parallel-settings-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ assistant: { enabled: true } }));
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });
  let notifiedParallel: number | undefined;
  const states = createModuleStates();
  states.set({
    name: 'ia',
    kind: 'public',
    status: 'on',
    configPath: ['assistant'],
    schema: iaSettingsSchema,
  });
  const caller = createSettingsRouter({
    states,
    configPath: path,
    onCoreSaved: (saved) => {
      notifiedParallel = saved.assistant.parallel;
    },
  }).createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'loopback' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });
  const ia = await caller.config({ module: 'ia' });
  assert.equal(getAt(ia.value, ['parallel']), 1);
  assert.equal(getAt(ia.schema, ['properties', 'parallel', 'title']), 'Richieste in parallelo');
  assert.equal((await caller.save({ module: 'ia', value: { ...iaSettingsSchema.parse({}), parallel: 3 } })).ok, true);
  assert.equal(notifiedParallel, 3);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).assistant.parallel, 3);
  assert.equal((await caller.saveCore({ assistant: { parallel: 2 } })).ok, true);
  assert.equal(notifiedParallel, 2);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).assistant.parallel, 2);
});

void test(
  'modules returns benefit and usedBy matched by name or provides, omitting usedBy when empty',
  { timeout: 10_000 },
  async (t) => {
    const db = openDb(':memory:');
    const files = createFiles();
    const jobs = createJobRunner(db, streamSpawn, 2);
    t.after(async () => {
      jobs.close();
      await files.close();
      db.$client.close();
    });
    const states = createModuleStates();
    states.set({
      name: 'provider',
      kind: 'public',
      status: 'on',
      configPath: ['provider'],
      benefit: 'le previsioni del tempo in Oggi',
      provides: ['forecast'],
    });
    states.set({
      name: 'req-by-cap',
      kind: 'private',
      status: 'on',
      configPath: ['modules', 'req-by-cap'],
      requires: ['forecast'],
    });
    states.set({
      name: 'opt-by-name',
      kind: 'private',
      status: 'off',
      configPath: ['modules', 'opt-by-name'],
      optional: { provider: 'Integrazione opzionale' },
    });
    states.set({
      name: 'opt-by-cap',
      kind: 'public',
      status: 'on',
      configPath: ['opt-by-cap'],
      optional: { forecast: 'Mostra le previsioni' },
      requires: ['opt-by-cap'],
    });
    const caller = createSettingsRouter({ states }).createCaller({
      db,
      files,
      jobs,
      run: createFakeDesktop(),
      config: emptyConfig,
      client: { kind: 'loopback' },
      remoteAddress: '',
      sockets: createDeviceSockets(),
      restart: () => false,
    });
    const byName = new Map((await caller.modules()).map((entry) => [entry.name, entry]));
    const provider = byName.get('provider');
    assert.equal(provider?.benefit, 'le previsioni del tempo in Oggi');
    assert.deepEqual(provider?.usedBy, ['opt-by-cap', 'opt-by-name', 'req-by-cap']);

    const reqByCap = byName.get('req-by-cap');
    assert.equal(reqByCap?.benefit, undefined);
    assert.equal('usedBy' in (reqByCap ?? {}), false);

    const optByCap = byName.get('opt-by-cap');
    assert.equal('usedBy' in (optByCap ?? {}), false);
  },
);
