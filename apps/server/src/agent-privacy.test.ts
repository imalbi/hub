import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { openDb } from './db/index.ts';
import { agentCalls } from './db/schema.ts';
import { isClosedToAgents } from './core/agent-privacy.ts';
import { callAgentAction } from './core/agent-action.ts';
import { createDeviceSockets } from './core/auth.ts';
import { configSchema, emptyConfig } from './core/config.ts';
import { createConfirmations } from './core/confirmations.ts';
import { streamSpawn } from './core/exec.ts';
import { createFiles } from './core/files.ts';
import { createJobRunner } from './core/jobs.ts';
import { jobProcedure, protectedProcedure, router } from './core/trpc.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';

const replySchema = z.object({
  result: z
    .object({
      isError: z.boolean().optional(),
      content: z.array(z.object({ text: z.string() })).optional(),
      tools: z.array(z.object({ name: z.string() })).optional(),
      resources: z.array(z.object({ uri: z.string() })).optional(),
      contents: z.array(z.object({ text: z.string() })).optional(),
    })
    .optional(),
  error: z.object({ message: z.string() }).optional(),
});

async function setup(t: TestContext, closedModules: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'hub-agent-privacy-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({ mcp: { closedModules } }));
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ mcp: { closedModules } }),
    settings: { configPath },
    deps: {
      run: createFakeDesktop(),
      spawn: (_bin, _args, line) => {
        line('private line', 'stdout');
        return { kill() {} };
      },
      testRouters: {
        demo: router({
          job: jobProcedure
            .meta({ label: 'Job di prova', description: 'Start a fake job', job: true })
            .mutation(({ ctx }) => ctx.startJob('fake-job', [])),
        }),
      },
    },
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const mcp = async (method: string, params: object = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
    return replySchema.parse(res.json());
  };
  const call = async (name: string, args: object = {}) => {
    const { result } = await mcp('tools/call', { name, arguments: args });
    return { refused: result?.isError === true, text: result?.content?.[0]?.text ?? '' };
  };
  const desk = (path: string, payload: object = {}) => app.inject({ method: 'POST', url: `/trpc/${path}`, payload });
  return { app, mcp, call, desk, configPath };
}

const closed = /closed to agents/;

void test('A1: a closed module is neither offered nor served to an agent, under any name', async (t) => {
  const { mcp, call } = await setup(t, ['notes']);
  const tools = (await mcp('tools/list')).result?.tools?.map(({ name }) => name) ?? [];
  assert.equal(
    tools.some((name) => name.startsWith('notes_')),
    false,
  );
  assert.ok(tools.includes('calendar_add'));
  for (const name of ['notes.add', 'notes_add']) {
    const answer = await call(name, { text: 'x' });
    assert.equal(answer.refused, true);
    assert.match(answer.text, closed);
  }
  const uris = (await mcp('resources/list')).result?.resources?.map(({ uri }) => uri) ?? [];
  assert.equal(uris.includes('hub://notes/open'), false);
  assert.ok(uris.includes('hub://audio'));
  const read = await mcp('resources/read', { uri: 'hub://notes/open' });
  assert.equal(read.result, undefined);
  assert.ok(read.error);
});

void test('A1: with nothing closed an agent uses the module as before', async (t) => {
  const { mcp, call } = await setup(t, []);
  assert.equal((await call('notes_add', { text: 'x' })).refused, false);
  assert.match((await mcp('resources/read', { uri: 'hub://notes/open' })).result?.contents?.[0]?.text ?? '', /"x"/);
});

void test('A1: settings and job output do not give back what a closed module holds', async (t) => {
  const { call, desk } = await setup(t, ['calendar', 'demo']);
  for (const [name, args] of [
    ['settings_config', { module: 'calendar' }],
    ['settings_save', { module: 'calendar', enabled: true }],
  ] as const)
    assert.match((await call(name, args)).text, closed);
  assert.equal((await call('settings_config', { module: 'notes' })).refused, false);

  const jobId = (await desk('demo.job')).json().result.data.jobId;
  assert.match((await call('jobs_output', { jobId })).text, closed);
});

void test('A1: closing Posta also closes the mail Lavoro has read', () => {
  const config = { ...emptyConfig, mcp: { ...emptyConfig.mcp, closedModules: ['mail'] } };
  assert.equal(isClosedToAgents(config, 'lavoro.mailCheck.todos'), true);
  assert.equal(isClosedToAgents(config, 'lavoro.shortlist'), false);
});

void test('A2: the owner keeps every action of a closed module', async (t) => {
  const { app, desk } = await setup(t, ['notes']);
  assert.equal((await desk('notes.add', { text: 'mine' })).statusCode, 200);
  const list = (await app.inject('/trpc/registry.list')).json().result.data;
  assert.ok(list.some(({ path }: { path: string }) => path === 'notes.add'));
});

void test('A3: an agent cannot open or close a module, the owner can and it counts from the next call', async (t) => {
  const { call, desk, configPath } = await setup(t, ['notes']);
  const before = await readFile(configPath, 'utf8');
  for (const closedModules of [[], ['notes', 'calendar']]) {
    const answer = await call('settings_saveCore', { mcp: { closedModules } });
    assert.match(answer.text, /manual change/);
  }
  assert.equal(await readFile(configPath, 'utf8'), before);
  assert.match((await call('notes_add', { text: 'x' })).text, closed);

  const typo = await desk('settings.saveCore', { mcp: { closedModules: ['calendario'] } });
  assert.equal(typo.statusCode, 422);
  assert.match(typo.json().error.data.issues[0].message, /Modulo sconosciuto: calendario\. Nomi validi: .*calendar/);
  assert.equal(await readFile(configPath, 'utf8'), before);

  assert.equal((await desk('settings.saveCore', { mcp: { closedModules: ['Calendar'] } })).json().result.data.ok, true);
  assert.equal((await call('notes_add', { text: 'x' })).refused, false);
  assert.match((await call('calendar_add', {})).text, closed);
});

void test('A4: a confirmation asked before the closing does not run after it; Hub itself is not an agent', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  let ran = 0;
  const app = router({
    demo: router({
      wipe: protectedProcedure
        .meta({ label: 'Svuota', description: 'Wipe', danger: true })
        .input(z.object({ confirmed: z.literal(true) }))
        .mutation(() => ++ran),
    }),
  });
  const confirmations = createConfirmations();
  // Somebody has to be able to confirm.
  confirmations.subscribe(() => {});
  const config = { ...emptyConfig, mcp: { ...emptyConfig.mcp, closedModules: [] as string[] } };
  const client = { kind: 'agent' as const, agentId: 0, name: 'Test' };
  const context = {
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config,
    client,
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  };
  const ask = async (internal: boolean) => {
    const { result } = await callAgentAction(app, confirmations, context, client, 'demo.wipe', {}, { internal });
    return z.object({ id: z.string() }).parse(result).id;
  };
  const id = await ask(false);
  config.mcp.closedModules = ['demo'];
  await confirmations.confirm(id, { kind: 'loopback' });
  const after = confirmations.status(id, 0);
  assert.equal(after.state, 'failed');
  assert.match('error' in after ? after.error : '', closed);
  assert.equal(ran, 0);

  await confirmations.confirm(await ask(true), { kind: 'loopback' });
  assert.equal(ran, 1);
  const refused = await callAgentAction(app, confirmations, context, client, 'demo.wipe');
  assert.equal(refused.isError, true);
  assert.equal((await db.select().from(agentCalls)).length, 3);
});
