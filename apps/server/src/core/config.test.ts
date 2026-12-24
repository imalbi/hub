import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertCanListen, configFilePath, loadConfig } from './config.ts';

const dir = mkdtempSync(join(tmpdir(), 'hub-config-'));

function configFile(content: string) {
  const path = join(dir, `${Math.random()}.json`);
  writeFileSync(path, content);
  return path;
}

void test('a missing config file is an empty config', () => {
  assert.deepEqual(loadConfig(join(dir, 'missing.json')), {
    assistant: {
      enabled: false,
      model: 'local:qwen4-35b-a3b-compact',
      numCtx: 16384,
      parallel: 1,
      cloud: { mode: 'fallback', active: '', profiles: [] },
    },
    audio: { outputs: [] },
    backup: { enabled: true },
    brief: { monday: 9, tuesday: 9, wednesday: 9, thursday: 9, friday: 9, saturday: 9, sunday: 9 },
    jobs: { maxConcurrent: 2 },
    mcp: { enabled: true, client: 'claude', closedModules: [] },
    privacy: { closedToAssistant: [] },
    modulesOff: [],
    calendar: { secretary: { enabled: true, leadMinutes: 30 } },
    server: {
      role: 'standalone',
      deviceTokenTtlDays: 90,
      host: '127.0.0.1',
      trustLoopback: true,
      allowedOrigins: [],
      wakeTargets: {},
      nodeId: 'hub',
      nodeTokenTtlDays: 180,
      fallbackAfterMs: 60000,
      remotePolicy: { allowDanger: false, denyActions: ['system.powerOff', 'system.reboot'] },
    },
    pomodoro: { focusMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, longBreakEvery: 4 },
    theme: {},
    system: { monitors: [] },
  });
});

void test('a pre-step-228 config with a bare local model id loads unchanged', () => {
  const loaded = loadConfig(configFile('{"assistant":{"enabled":true,"model":"gemma4:12b-it-qat"}}'));
  assert.equal(loaded.assistant.enabled, true);
  assert.equal(loaded.assistant.model, 'gemma4:12b-it-qat');
});

void test('Pomodoro durations accept fractions for fixtures and reject non-positive values', () => {
  assert.equal(loadConfig(configFile('{"pomodoro":{"focusMinutes":0.05}}')).pomodoro.focusMinutes, 0.05);
  for (const pomodoro of [
    { focusMinutes: 0 },
    { shortBreakMinutes: -1 },
    { longBreakMinutes: 0 },
    { longBreakEvery: 1.5 },
  ]) {
    assert.throws(() => loadConfig(configFile(JSON.stringify({ pomodoro }))), /pomodoro/);
  }
});

void test('server.allowedOrigins is read from the config', () => {
  const path = configFile('{ "server": { "allowedOrigins": ["https://hub.example"] } }');
  assert.deepEqual(loadConfig(path).server.allowedOrigins, ['https://hub.example']);
});

void test('an invalid config fails with a message naming the file and the field', () => {
  const path = configFile('{ "audio": { "outputs": [{ "label": "Cuffie" }] } }');
  assert.throws(
    () => loadConfig(path),
    (error: Error) => error.message.includes(path) && error.message.includes('match'),
  );
  assert.throws(() => loadConfig(configFile('not json')), /not valid JSON/);
});

void test('config.example.json is a valid config', () => {
  const example = fileURLToPath(new URL('../../../../config.example.json', import.meta.url));
  assert.equal(loadConfig(example).audio.outputs.length > 0, true);
});

void test('server.host defaults to loopback and can be set', () => {
  assert.equal(loadConfig(join(dir, 'missing.json')).server.host, '127.0.0.1');
  assert.equal(loadConfig(configFile('{ "server": { "host": "0.0.0.0" } }')).server.host, '0.0.0.0');
});

void test('server.trustLoopback defaults to true and can be set to false', () => {
  assert.equal(loadConfig(join(dir, 'missing.json')).server.trustLoopback, true);
  assert.equal(loadConfig(configFile('{ "server": { "trustLoopback": false } }')).server.trustLoopback, false);
});

void test('startup refuses a LAN host with an empty origin allowlist, and says what to add', () => {
  const lan = loadConfig(configFile('{ "server": { "host": "0.0.0.0" } }'));
  assert.throws(() => assertCanListen(lan), /allowedOrigins.*http:\/\/<pc-name>\.local:4180/);
  for (const host of ['127.0.0.1', '::1', 'localhost']) {
    assert.doesNotThrow(() => assertCanListen({ ...lan, server: { ...lan.server, host } }));
  }
  assert.doesNotThrow(() =>
    assertCanListen({
      ...lan,
      server: {
        role: 'standalone',
        deviceTokenTtlDays: 90,
        host: '0.0.0.0',
        trustLoopback: true,
        allowedOrigins: ['http://hub.example:4180'],
        wakeTargets: {},
        nodeId: 'hub',
        nodeTokenTtlDays: 180,
        fallbackAfterMs: 60000,
        remotePolicy: { allowDanger: false, denyActions: ['system.powerOff', 'system.reboot'] },
      },
    }),
  );
});

void test('device TTL defaults to 90 days and accepts only bounded whole days', () => {
  assert.equal(loadConfig(configFile('{}')).server.deviceTokenTtlDays, 90);
  assert.equal(loadConfig(configFile('{"server":{"deviceTokenTtlDays":7}}')).server.deviceTokenTtlDays, 7);
  for (const deviceTokenTtlDays of [0, -1, 1.5, 366])
    assert.throws(
      () => loadConfig(configFile(JSON.stringify({ server: { deviceTokenTtlDays } }))),
      /deviceTokenTtlDays/,
    );
});

void test('config selection prefers explicit override, then existing XDG config, then legacy fallback', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hub-config-selection-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const xdg = join(home, 'config with spaces');
  const legacy = fileURLToPath(new URL('../../../../config.local.json', import.meta.url));
  assert.equal(configFilePath({ XDG_CONFIG_HOME: xdg }, home), legacy);
  const file = join(xdg, 'hub/config.json');
  mkdirSync(join(xdg, 'hub'), { recursive: true });
  writeFileSync(file, '{}');
  assert.equal(configFilePath({ XDG_CONFIG_HOME: xdg }, home), file);
  assert.equal(
    configFilePath({ HUB_CONFIG: join(home, 'explicit.json'), XDG_CONFIG_HOME: xdg }, home),
    join(home, 'explicit.json'),
  );
  const defaultXdg = join(home, '.config/hub/config.json');
  mkdirSync(join(home, '.config/hub'), { recursive: true });
  writeFileSync(defaultXdg, '{}');
  assert.equal(configFilePath({}, home), defaultXdg);
  assert.equal(configFilePath({ XDG_CONFIG_HOME: '' }, home), defaultXdg);
  assert.equal(configFilePath({ XDG_CONFIG_HOME: 'relative' }, home), defaultXdg);
  writeFileSync(file, 'invalid');
  assert.throws(() => loadConfig(configFilePath({ XDG_CONFIG_HOME: xdg }, home)), /not valid JSON/);
});

void test('server.wakeTargets validates MACs, defaults broadcast, and keeps explicit broadcast', () => {
  const valid = loadConfig(
    configFile(
      JSON.stringify({
        server: {
          wakeTargets: {
            'pc-main': { mac: '00:00:5e:00:53:01' },
            'pc-lab': { mac: '00-00-5e-00-53-02', broadcast: '192.0.2.255' },
          },
        },
      }),
    ),
  );
  assert.deepEqual(valid.server.wakeTargets, {
    'pc-main': { mac: '00:00:5e:00:53:01', broadcast: '255.255.255.255' },
    'pc-lab': { mac: '00-00-5e-00-53-02', broadcast: '192.0.2.255' },
  });
  assert.throws(
    () =>
      loadConfig(
        configFile(
          JSON.stringify({
            server: { wakeTargets: { 'pc-main': { mac: 'not-a-mac' } } },
          }),
        ),
      ),
    /Invalid MAC address/,
  );
  assert.throws(
    () =>
      loadConfig(
        configFile(
          JSON.stringify({
            server: { wakeTargets: { 'Invalid Name': { mac: '00:00:5e:00:53:01' } } },
          }),
        ),
      ),
    /wakeTargets/,
  );
});

void test('legacy backup.keep is ignored and dropped when parsing config', () => {
  const parsed = loadConfig(configFile(JSON.stringify({ backup: { enabled: true, keep: 14 } })));
  assert.deepEqual(parsed.backup, { enabled: true });
  assert.equal('keep' in parsed.backup, false);
});

void test('legacy assistant.decisionModel is ignored and dropped when parsing config', () => {
  const parsed = loadConfig(configFile(JSON.stringify({ assistant: { decisionModel: 'tev1:4b' } })));
  assert.equal('decisionModel' in parsed.assistant, false);
});

void test('calendar secretary defaults and enforces bounded integer leadMinutes', () => {
  assert.deepEqual(loadConfig(configFile('{}')).calendar.secretary, { enabled: true, leadMinutes: 30 });
  assert.deepEqual(
    loadConfig(configFile('{"calendar":{"secretary":{"enabled":false,"leadMinutes":5}}}')).calendar.secretary,
    {
      enabled: false,
      leadMinutes: 5,
    },
  );
  assert.equal(
    loadConfig(configFile('{"calendar":{"secretary":{"leadMinutes":180}}}')).calendar.secretary.leadMinutes,
    180,
  );
  for (const leadMinutes of [4, 181, 0, -5, 15.5]) {
    assert.throws(
      () => loadConfig(configFile(JSON.stringify({ calendar: { secretary: { leadMinutes } } }))),
      /leadMinutes/,
    );
  }
});

void test('assistant.cloud profile perMinute defaults to 30, accepts 1..40, rejects out of bounds, and drops legacy dailyCap', () => {
  const empty = loadConfig(configFile('{}')).assistant.cloud;
  assert.deepEqual(empty, { mode: 'fallback', active: '', profiles: [] });

  const one = loadConfig(configFile('{"assistant":{"cloud":{"perMinute":1}}}'));
  assert.equal(one.assistant.cloud.profiles[0]?.perMinute, 1);
  const forty = loadConfig(configFile('{"assistant":{"cloud":{"perMinute":40}}}'));
  assert.equal(forty.assistant.cloud.profiles[0]?.perMinute, 40);
  for (const perMinute of [0, -1, 41, 1.5]) {
    assert.throws(() => loadConfig(configFile(JSON.stringify({ assistant: { cloud: { perMinute } } }))), /perMinute/);
    assert.throws(
      () =>
        loadConfig(
          configFile(
            JSON.stringify({
              assistant: {
                cloud: {
                  mode: 'fallback',
                  active: 'p1',
                  profiles: [{ id: 'p1', name: 'P1', url: 'https://cloud.test/v1', perMinute }],
                },
              },
            }),
          ),
        ),
      /perMinute/,
    );
  }
  const legacy = loadConfig(configFile('{"assistant":{"cloud":{"dailyCap":200,"url":"https://cloud.test/v1"}}}'));
  assert.equal(legacy.assistant.cloud.profiles[0]?.perMinute, 30);
  assert.equal('dailyCap' in legacy.assistant.cloud, false);
});

void test('legacy flat cloud config migrates NVIDIA, Groq, Gemini, and unknown hosts with reasoning low', () => {
  const nvidia = loadConfig(
    configFile(
      JSON.stringify({
        assistant: {
          cloud: {
            url: 'https://integrate.api.nvidia.com/v1',
            apiKey: 'sk-nv',
            model: 'm-nv',
            mode: 'preferred',
            perMinute: 20,
          },
        },
      }),
    ),
  );
  assert.deepEqual(nvidia.assistant.cloud, {
    mode: 'preferred',
    active: 'nvidia',
    profiles: [
      {
        id: 'nvidia',
        name: 'NVIDIA',
        url: 'https://integrate.api.nvidia.com/v1',
        apiKey: 'sk-nv',
        model: 'm-nv',
        perMinute: 20,
        reasoning: 'low',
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
  });

  const groq = loadConfig(
    configFile(
      JSON.stringify({
        assistant: {
          cloud: {
            url: 'https://api.groq.com/openai/v1',
            apiKey: 'sk-gr',
            model: 'llama',
            mode: 'fallback',
            perMinute: 15,
          },
        },
      }),
    ),
  );
  assert.equal(groq.assistant.cloud.active, 'groq');
  assert.equal(groq.assistant.cloud.profiles[0]?.id, 'groq');
  assert.equal(groq.assistant.cloud.profiles[0]?.reasoning, 'low');
  assert.deepEqual(
    groq.assistant.cloud.profiles.map((p) => p.id),
    ['groq', 'nvidia', 'gemini'],
  );

  const gemini = loadConfig(
    configFile(
      JSON.stringify({
        assistant: {
          cloud: {
            url: 'https://generativelanguage.googleapis.com/v1beta/openai/',
            apiKey: 'sk-gm',
            model: 'gemini-2.5-flash',
          },
        },
      }),
    ),
  );
  assert.equal(gemini.assistant.cloud.active, 'gemini');
  assert.deepEqual(
    gemini.assistant.cloud.profiles.map((p) => p.id),
    ['gemini', 'nvidia', 'groq'],
  );

  const unknown = loadConfig(
    configFile(
      JSON.stringify({
        assistant: {
          cloud: {
            url: 'https://cloud.example/v1',
            apiKey: 'sk-ex',
            model: 'm-ex',
            mode: 'preferred',
            perMinute: 12,
          },
        },
      }),
    ),
  );
  assert.deepEqual(unknown.assistant.cloud, {
    mode: 'preferred',
    active: 'default',
    profiles: [
      {
        id: 'default',
        name: 'Predefinito',
        url: 'https://cloud.example/v1',
        apiKey: 'sk-ex',
        model: 'm-ex',
        perMinute: 12,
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
  });
});

void test('new cloud profile shape round-trips and enforces profile limits, unique ids, and non-empty names', () => {
  const valid = {
    mode: 'preferred',
    active: 'groq',
    profiles: [
      {
        id: 'groq',
        name: 'Groq',
        url: 'https://api.groq.com/openai/v1',
        apiKey: 'sk-gr',
        model: 'qwen-32b',
        perMinute: 25,
        reasoning: 'none',
      },
    ],
  };
  assert.deepEqual(loadConfig(configFile(JSON.stringify({ assistant: { cloud: valid } }))).assistant.cloud, valid);

  const nineProfiles = Array.from({ length: 9 }, (_, i) => ({
    id: `p${i}`,
    name: `Profile ${i}`,
    url: 'https://cloud.example/v1',
  }));
  assert.throws(() => loadConfig(configFile(JSON.stringify({ assistant: { cloud: { profiles: nineProfiles } } }))));

  const duplicateIds = [
    { id: 'dup', name: 'One', url: 'https://cloud.example/v1' },
    { id: 'dup', name: 'Two', url: 'https://cloud.example/v1' },
  ];
  assert.throws(() => loadConfig(configFile(JSON.stringify({ assistant: { cloud: { profiles: duplicateIds } } }))));

  for (const name of ['', '   ', 'x'.repeat(41)]) {
    assert.throws(() =>
      loadConfig(
        configFile(
          JSON.stringify({
            assistant: { cloud: { profiles: [{ id: 'p1', name, url: 'https://cloud.example/v1' }] } },
          }),
        ),
      ),
    );
  }
});
