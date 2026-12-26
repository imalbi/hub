import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { MonitorConfig } from './config.ts';
import { systemModule } from './module.ts';
import { configSchema } from './config.ts';
import { configSchema as coreConfigSchema, emptyConfig } from '../../core/config.ts';
import { localUrl } from '../../core/llm-http.ts';
import { buildServer } from '../../server.ts';
import { createFakeDesktop, fakeMonitors } from '../../testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';
// The module reads the change of hands from the XDG config directory: never the real one.
const configHome = mkdtempSync(join(tmpdir(), 'hub-system-test-'));
process.env.XDG_CONFIG_HOME = configHome;
after(() => rmSync(configHome, { recursive: true, force: true }));

function changeHands(t: test.TestContext) {
  mkdirSync(join(configHome, 'hypr'), { recursive: true });
  writeFileSync(join(configHome, 'hypr/hyprlock.conf'), '');
  t.after(() => rmSync(join(configHome, 'hypr'), { recursive: true, force: true }));
}

const lockUnit = [
  'systemd-run',
  '--user',
  '--collect',
  '--quiet',
  '--unit=hub-lock',
  '--property=Type=exec',
  'hyprlock',
];

const monitors = [
  { output: 'DP-1', label: 'Principale', command: 'fake-monitor-DP-1' },
  { output: 'DP-2', label: 'Secondo', command: 'fake-monitor-DP-2' },
];

function setup(t: test.TestContext, configured: MonitorConfig[] | null = monitors, state = fakeMonitors()) {
  const system: string[][] = [];
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop({ system, monitors: state }) },
    config: configured === null ? emptyConfig : { ...emptyConfig, system: { monitors: configured } },
  });
  t.after(() => app.close());
  const call = (path: string, input: object = {}, remoteAddress?: string) =>
    app.inject({
      method: 'POST',
      url: `/trpc/system.${path}`,
      headers: { 'content-type': 'application/json' },
      payload: input,
      remoteAddress,
    });
  return { system, call, app };
}

void test('each action runs its exact command through the fake desktop', async (t) => {
  const { system, call } = setup(t);
  assert.equal((await call('lock')).statusCode, 200);
  assert.equal((await call('toggleWorkspace', { name: 'communication' })).statusCode, 200);
  assert.equal((await call('toggleWorkspace', { name: 'music' })).statusCode, 200);
  assert.equal((await call('toggleWorkspace', { name: 'hub' })).statusCode, 200);
  for (const path of ['suspend', 'reboot', 'powerOff'])
    assert.equal((await call(path, { confirmed: true })).statusCode, 200, path);
  assert.deepEqual(system, [
    ['caelestia', 'shell', 'lock', 'lock'],
    ['caelestia', 'toggle', 'communication'],
    ['caelestia', 'toggle', 'music'],
    ['caelestia', 'toggle', 'hub'],
    ['systemctl', 'suspend'],
    ['systemctl', 'reboot'],
    ['systemctl', 'poweroff'],
  ]);
});

void test('after the change of hands lock and workspaces leave Caelestia, without a restart', async (t) => {
  const { system, call } = setup(t);
  changeHands(t);
  assert.equal((await call('lock')).statusCode, 200);
  assert.equal((await call('toggleWorkspace', { name: 'hub' })).statusCode, 200);
  assert.deepEqual(system, [lockUnit, ['hyprctl', 'eval', 'require("utils.functions").toggle("hub")()']]);
});

// `pidof` says whether a hyprlock is up, `hyprctl locked` whether the compositor holds the session: `lockedAfter` is the
// number of reads that still answer false.
for (const { title, up, lockedAfter, startCode, starts, status } of [
  { title: 'already locked: nothing is started', up: true, lockedAfter: 0, startCode: 0, starts: 0, status: 200 },
  {
    title: 'a locked session whose hyprlock died gets a new one',
    up: false,
    lockedAfter: 0,
    startCode: 0,
    starts: 1,
    status: 200,
  },
  { title: 'locked a moment after the start', up: false, lockedAfter: 2, startCode: 0, starts: 1, status: 200 },
  {
    title: 'an orphan hyprlock is not "locked" and no second one starts',
    up: true,
    lockedAfter: Infinity,
    startCode: 0,
    starts: 0,
    status: 500,
  },
  {
    title: 'a hyprlock that exits at once is an error',
    up: false,
    lockedAfter: Infinity,
    startCode: 0,
    starts: 1,
    status: 500,
  },
  {
    title: 'a hyprlock that cannot start is an error',
    up: false,
    lockedAfter: Infinity,
    startCode: 1,
    starts: 1,
    status: 500,
  },
]) {
  void test(title, async (t) => {
    changeHands(t);
    const started: string[][] = [];
    let reads = 0;
    const app = buildServer({
      dbPath: ':memory:',
      config: emptyConfig,
      deps: {
        run: async (bin, args) => {
          const answer = (code: number, stdout = '') => ({ stdout, stderr: '', code });
          if (bin === 'pidof') return answer(up ? 0 : 1);
          if (bin === 'hyprctl') return answer(0, reads++ < lockedAfter ? 'false\n' : 'true\n');
          started.push([bin, ...args]);
          return answer(startCode);
        },
      },
    });
    t.after(() => app.close());
    const response = await app.inject({ method: 'POST', url: '/trpc/system.lock', payload: {} });
    assert.equal(response.statusCode, status);
    assert.deepEqual(
      started,
      Array.from({ length: starts }, () => lockUnit),
    );
  });
}

void test('a Lua error from the toggle is an error even when hyprctl exits zero', async (t) => {
  changeHands(t);
  const app = buildServer({
    dbPath: ':memory:',
    config: emptyConfig,
    deps: { run: async () => ({ stdout: 'error: no module', stderr: '', code: 0 }) },
  });
  t.after(() => app.close());
  const payload = { name: 'music' };
  const response = await app.inject({ method: 'POST', url: '/trpc/system.toggleWorkspace', payload });
  assert.equal(response.statusCode, 500);
});

void test('the Sistema module asks for hyprlock instead of Caelestia after the change', (t) => {
  assert.ok(systemModule.tools?.includes('caelestia'));
  changeHands(t);
  assert.deepEqual(systemModule.tools, ['hyprlock', 'systemctl', 'hyprctl']);
});

void test('power actions need the hold confirmation; workspaces outside the list and the LAN are refused', async (t) => {
  const { system, call } = setup(t);
  for (const path of ['suspend', 'reboot', 'powerOff']) assert.equal((await call(path)).statusCode, 412, path);
  assert.equal((await call('toggleWorkspace', { name: 'unknown' })).statusCode, 400);
  assert.equal((await call('lock', {}, '192.0.2.20')).statusCode, 401);
  assert.deepEqual(system, []);
});

void test('without a powerstat directory the consumption is null', async (t) => {
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() }, config: emptyConfig });
  t.after(() => app.close());
  const response = await app.inject('/trpc/system.power');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { result: { data: null } });
});

void test('the toggle runs the command of the monitor it names, with no arguments, and only that one', async (t) => {
  const state = fakeMonitors();
  const { system, call } = setup(t, monitors, state);
  assert.equal((await call('monitor.toggle', { output: 'DP-2' })).statusCode, 200);
  assert.deepEqual(system, [['fake-monitor-DP-2']]);
  assert.equal(state['DP-2'], false);
  assert.equal(state['DP-1'], false);
  assert.equal((await call('monitor.toggle', { output: 'DP-1' })).statusCode, 200);
  assert.deepEqual(system, [['fake-monitor-DP-2'], ['fake-monitor-DP-1']]);
  assert.equal(state['DP-1'], true);
});

void test('an output outside the list is refused, and an empty list answers 412 with nothing run', async (t) => {
  const { system, call } = setup(t);
  assert.equal((await call('monitor.toggle', { output: 'DP-9' })).statusCode, 400);
  assert.equal((await call('monitor.toggle', {})).statusCode, 400);
  assert.deepEqual(system, []);
  const none = setup(t, []);
  assert.equal((await none.call('monitor.toggle', { output: 'DP-1' })).statusCode, 412);
  assert.deepEqual(none.system, []);
  const state = await none.app.inject('/trpc/system.monitors');
  assert.deepEqual(state.json(), { result: { data: [] } });
});

void test('a failing command is a server error, and the state query reads every configured entry at once', async (t) => {
  const { call } = setup(t, [{ output: 'DP-1', label: 'Principale', command: 'missing-script' }]);
  assert.equal((await call('monitor.toggle', { output: 'DP-1' })).statusCode, 500);
  const both = setup(t);
  const response = await both.app.inject('/trpc/system.monitors');
  assert.deepEqual(response.json().result.data, [
    {
      output: 'DP-1',
      label: 'Principale',
      state: 'on',
      orientation: 'horizontal',
      supportsHorizontal: false,
      supportsVertical: false,
    },
    {
      output: 'DP-2',
      label: 'Secondo',
      state: 'off',
      orientation: null,
      supportsHorizontal: false,
      supportsVertical: false,
    },
  ]);
});

void test('orientation runs only the configured command, without arguments', async (t) => {
  const output = 'DP-1';
  const { call, system, app } = setup(t, [
    {
      output,
      label: 'Monitor',
      command: 'unused',
      horizontalCommand: `fake-horizontal-${output}`,
      verticalCommand: `fake-vertical-${output}`,
    },
  ]);
  for (const orientation of ['vertical', 'horizontal']) {
    assert.equal((await call('monitor.setOrientation', { output, orientation })).statusCode, 200);
    assert.equal((await app.inject('/trpc/system.monitors')).json().result.data[0].orientation, orientation);
  }
  assert.deepEqual(system, [[`fake-vertical-${output}`], [`fake-horizontal-${output}`]]);
});

void test('missing orientation commands and outputs fail closed, invalid input and LAN are refused', async (t) => {
  const output = 'DP-1';
  const { call, system } = setup(t, [
    { output, label: 'Monitor', command: 'unused', horizontalCommand: 'missing-script' },
  ]);
  assert.equal((await call('monitor.setOrientation', { output, orientation: 'vertical' })).statusCode, 412);
  assert.equal(
    (await call('monitor.setOrientation', { output: 'unknown', orientation: 'horizontal' })).statusCode,
    412,
  );
  assert.equal((await call('monitor.setOrientation', { output, orientation: 'diagonal' })).statusCode, 400);
  assert.equal((await call('monitor.setOrientation', { output })).statusCode, 400);
  assert.equal(
    (await call('monitor.setOrientation', { output, orientation: 'horizontal' }, '192.0.2.20')).statusCode,
    401,
  );
  assert.deepEqual(system, []);
  assert.equal((await call('monitor.setOrientation', { output, orientation: 'horizontal' })).statusCode, 500);
});

void test('orientation config remains optional, nonempty and manual', () => {
  const schema = configSchema.unwrap().shape.monitors.unwrap().element;
  for (const field of [schema.shape.horizontalCommand, schema.shape.verticalCommand]) {
    assert.equal(field.meta()?.manual, true);
    assert.equal(field.safeParse(undefined).success, true);
    assert.equal(field.safeParse('').success, false);
  }
});

async function tool(app: ReturnType<typeof buildServer>, method: string, params?: object) {
  const response = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method, params },
  });
  assert.equal(response.statusCode, 200);
  const line = response.body.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(line ? line.slice(6) : response.body);
}

for (const configuration of ['missing', 'empty', 'configured']) {
  void test(`monitor discovery and tool execution respect ${configuration} config`, async (t) => {
    const { app, system, call } = setup(
      t,
      configuration === 'configured' ? monitors : configuration === 'missing' ? null : [],
    );
    const registry = (await app.inject('/trpc/registry.list')).json().result.data;
    const listed = await tool(app, 'tools/list');
    for (const path of ['system.monitor.toggle', 'system.monitor.setOrientation']) {
      const available = configuration === 'configured' && path.endsWith('.toggle');
      assert.equal(
        registry.some((action: { path: string }) => action.path === path),
        available,
        path,
      );
      assert.equal(
        listed.result.tools.some((entry: { name: string }) => entry.name === path.replaceAll('.', '_')),
        available,
        path,
      );
    }
    const result = await tool(app, 'tools/call', { name: 'system.monitor.toggle', arguments: { output: 'DP-1' } });
    assert.equal(result.result.isError ?? false, configuration !== 'configured');
    if (configuration !== 'configured') {
      assert.equal((await call('monitor.toggle', { output: 'DP-1' })).statusCode, 412);
      assert.equal((await call('monitor.setOrientation', { output: 'DP-1', orientation: 'vertical' })).statusCode, 412);
    }
    assert.deepEqual(system, configuration === 'configured' ? [['fake-monitor-DP-1']] : []);
  });
}

for (const state of ['absent', 'unknown']) {
  void test(`an ${state} monitor refuses toggle and orientation without a command`, async (t) => {
    const calls: string[][] = [];
    const app = buildServer({
      dbPath: ':memory:',
      config: {
        ...emptyConfig,
        system: {
          monitors: [
            {
              output: 'DP-1',
              label: 'Monitor',
              command: 'fake-monitor-DP-1',
              verticalCommand: 'fake-vertical-DP-1',
            },
          ],
        },
      },
      deps: {
        run: async (bin, args) => {
          if (bin === 'hyprctl') return { stdout: state === 'absent' ? '[]' : 'invalid', stderr: '', code: 0 };
          calls.push([bin, ...args]);
          return { stdout: '', stderr: '', code: 0 };
        },
      },
    });
    t.after(() => app.close());
    for (const { path, input } of [
      { path: 'toggle', input: { output: 'DP-1' } },
      { path: 'setOrientation', input: { output: 'DP-1', orientation: 'vertical' } },
    ]) {
      const response = await app.inject({ method: 'POST', url: `/trpc/system.monitor.${path}`, payload: input });
      assert.equal(response.statusCode, 412);
      const result = await tool(app, 'tools/call', { name: `system.monitor.${path}`, arguments: input });
      assert.equal(result.result.isError, true);
    }
    assert.deepEqual(calls, []);
  });
}

void test('configured orientation is discoverable and executable through agent tools', async (t) => {
  const { app, system } = setup(t, [
    {
      output: 'DP-2',
      label: 'Monitor',
      command: 'fake-monitor-DP-2',
      verticalCommand: 'fake-vertical-DP-2',
    },
  ]);
  const registry = (await app.inject('/trpc/registry.list')).json().result.data;
  assert.equal(
    registry.some((action: { path: string }) => action.path === 'system.monitor.setOrientation'),
    true,
  );
  const listed = await tool(app, 'tools/list');
  assert.equal(
    listed.result.tools.some((entry: { name: string }) => entry.name === 'system_monitor_setOrientation'),
    true,
  );
  const result = await tool(app, 'tools/call', {
    name: 'system.monitor.setOrientation',
    arguments: { output: 'DP-2', orientation: 'vertical' },
  });
  assert.equal(result.result.isError ?? false, false);
  assert.deepEqual(system, [['fake-vertical-DP-2']]);
});

void test('227: system.localEngine reports idle at start and spilled after local LLM use with >256 MiB GTT', async (t) => {
  const warnings: unknown[] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: coreConfigSchema.parse({
      assistant: { enabled: true, model: 'local:test' },
    }),
    deps: {
      run: createFakeDesktop(),
      hasTool: () => true,
      readLocalEngineMemory: async () => ({ processGttMib: 1506, cardGttMib: 1800 }),
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url !== localUrl) return new Response('unexpected', { status: 500 });
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: null,
                tool_calls: [{ function: { name: 'hub_answer', arguments: JSON.stringify({ text: 'ok' }) } }],
              },
            },
          ],
        });
      },
    },
  });
  t.after(() => app.close());
  app.log.warn = (first: unknown) => {
    warnings.push(first);
  };

  const idle = (await app.inject('/trpc/system.localEngine')).json().result.data;
  assert.deepEqual(idle, { spilled: false, processGttMib: null, cardGttMib: null });

  const asked = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'ciao' },
  });
  assert.equal(asked.statusCode, 200);

  let state = (await app.inject('/trpc/system.localEngine')).json().result.data;
  for (let i = 0; i < 20 && !state.spilled; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    state = (await app.inject('/trpc/system.localEngine')).json().result.data;
  }
  assert.deepEqual(state, { spilled: true, processGttMib: 1506, cardGttMib: 1800 });
  assert.equal(warnings.length, 1);
});
