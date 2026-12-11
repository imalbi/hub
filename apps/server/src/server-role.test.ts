import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { emptyConfig } from './core/config.ts';
import { publicModules } from './modules.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';

const moduleCorePath = fileURLToPath(new URL('./core/module.ts', import.meta.url));
const trpcCorePath = fileURLToPath(new URL('./core/trpc.ts', import.meta.url));

type ModuleEntry = {
  name: string;
  kind: 'public' | 'private';
  status: 'on' | 'off' | 'failed';
  hasConfig: boolean;
  reason?: 'other-node' | 'primary-node';
  note?: string;
};

async function trpcGet<T>(app: ReturnType<typeof buildServer>, path: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url: `/trpc/${path}` });
  assert.equal(res.statusCode, 200, `${path}: ${res.body}`);
  return res.json<{ result: { data: T } }>().result.data;
}

async function trpcPost<T>(app: ReturnType<typeof buildServer>, path: string, payload: object): Promise<T> {
  const res = await app.inject({
    method: 'POST',
    url: `/trpc/${path}`,
    headers: { 'content-type': 'application/json' },
    payload,
  });
  assert.equal(res.statusCode, 200, `${path}: ${res.body}`);
  return res.json<{ result: { data: T } }>().result.data;
}

function writeTestModule(root: string, name: string, runsOnLine = '') {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, 'server.ts'),
    `import { defineModule } from ${JSON.stringify(moduleCorePath)};
import { protectedProcedure, router } from ${JSON.stringify(trpcCorePath)};
export default defineModule({
  name: ${JSON.stringify(name)},
  ${runsOnLine}
  create() {
    return {
      router: router({
        ping: protectedProcedure.query(() => 'pong'),
      }),
    };
  },
});
`,
  );
}

void test('default standalone role keeps every public module on', async (t) => {
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() }, config: emptyConfig });
  t.after(() => app.close());

  const listed = await trpcGet<ModuleEntry[]>(app, 'settings.modules');
  const enabled = await trpcGet<string[]>(app, 'modules.enabled');
  for (const mod of publicModules) {
    const entry = listed.find((item) => item.name === mod.name);
    assert.equal(entry?.status, 'on', mod.name);
    assert.equal(entry?.reason, undefined, mod.name);
    assert.equal(enabled.includes(mod.name), true, mod.name);
  }
});

void test('primary role leaves desktop modules off with reason other-node while notes, calendar, pomodoro and theme keep working', async (t) => {
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' }, theme: {} },
  });
  t.after(() => app.close());

  const listed = await trpcGet<ModuleEntry[]>(app, 'settings.modules');
  const enabled = await trpcGet<string[]>(app, 'modules.enabled');

  for (const name of ['audio', 'media', 'system']) {
    const entry = listed.find((item) => item.name === name);
    assert.equal(entry?.status, 'off', name);
    assert.equal(entry?.reason, 'other-node', name);
    assert.equal(enabled.includes(name), false, name);
  }

  for (const path of ['audio.state', 'media.art', 'system.monitors']) {
    const res = await app.inject({ method: 'GET', url: `/trpc/${path}` });
    assert.equal(res.statusCode, 404, path);
  }

  // Theme stays on and returns null when no Caelestia file exists, while custom themes still work.
  const themeEntry = listed.find((item) => item.name === 'theme');
  assert.equal(themeEntry?.status, 'on');
  assert.equal(await trpcGet<unknown>(app, 'theme.caelestia'), null);

  // Notes, calendar, and pomodoro still read and write on primary.
  const note = await trpcPost<{ id: string }>(app, 'notes.add', { text: 'Nota dal primario' });
  const openNotes = await trpcGet<Array<{ id: string; text: string }>>(app, 'notes.open');
  assert.equal(
    openNotes.some((item) => item.id === note.id && item.text === 'Nota dal primario'),
    true,
  );

  const event = await trpcPost<{ id: string }>(app, 'calendar.add', {
    title: 'Evento dal primario',
    day: '2026-12-05',
  });
  const monthInput = encodeURIComponent(JSON.stringify({ from: '2026-12-01', to: '2026-12-31' }));
  const events = await trpcGet<Array<{ id: string; title: string }>>(app, `calendar.range?input=${monthInput}`);
  assert.equal(
    events.some((item) => item.id === event.id && item.title === 'Evento dal primario'),
    true,
  );

  await trpcPost<unknown>(app, 'pomodoro.start', {});
  assert.equal((await trpcGet<{ phase: string }>(app, 'pomodoro.state')).phase, 'focus');
  await trpcPost<unknown>(app, 'pomodoro.stop', {});
  assert.equal((await trpcGet<{ phase: string }>(app, 'pomodoro.state')).phase, 'idle');
});

void test('primary role plus modulesOff keeps disabled modules off with their own reason', async (t) => {
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    config: {
      ...emptyConfig,
      server: { ...emptyConfig.server, role: 'primary' },
      modulesOff: ['notes', 'audio'],
    },
  });
  t.after(() => app.close());

  const listed = await trpcGet<ModuleEntry[]>(app, 'settings.modules');
  const notes = listed.find((item) => item.name === 'notes');
  assert.equal(notes?.status, 'off');
  assert.equal(notes?.reason, undefined);

  // modulesOff wins over runsOn when both apply.
  const audio = listed.find((item) => item.name === 'audio');
  assert.equal(audio?.status, 'off');
  assert.equal(audio?.reason, undefined);

  // Desktop modules not in modulesOff still report other-node.
  const media = listed.find((item) => item.name === 'media');
  assert.equal(media?.status, 'off');
  assert.equal(media?.reason, 'other-node');
});

void test('a private module with no runsOn loads on both roles, while a desktop-bound one stays off on primary', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-role-modules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeTestModule(root, 'plain-mod');
  writeTestModule(root, 'desktop-mod', "runsOn: 'capability:desktop',");

  const standalone = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    moduleRoots: [root],
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'standalone' } },
  });
  t.after(() => standalone.close());
  assert.equal(await trpcGet<string>(standalone, 'plain-mod.ping'), 'pong');
  assert.equal(await trpcGet<string>(standalone, 'desktop-mod.ping'), 'pong');

  const primary = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    moduleRoots: [root],
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' } },
  });
  t.after(() => primary.close());
  assert.equal(await trpcGet<string>(primary, 'plain-mod.ping'), 'pong');
  const desktopRes = await primary.inject({ method: 'GET', url: '/trpc/desktop-mod.ping' });
  assert.equal(desktopRes.statusCode, 404);
  const listed = await trpcGet<ModuleEntry[]>(primary, 'settings.modules');
  assert.deepEqual(
    listed.find((item) => item.name === 'desktop-mod'),
    { name: 'desktop-mod', kind: 'private', status: 'off', reason: 'other-node', hasConfig: false },
  );
  assert.equal(listed.find((item) => item.name === 'plain-mod')?.status, 'on');
});
