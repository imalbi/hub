import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { offersPath, requestedModules } from './assistant-guard.ts';
import { configSchema } from './config.ts';

process.env.NODE_ENV = 'test';

const cloudUrl = 'https://cloud.test/openai/v1';
const bodySchema = z.object({
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});

// Resolves with the tool names the model received for one request, from the local or the cloud model.
async function offeredTools(text: string, via: 'local' | 'cloud') {
  let names: string[] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: {
        enabled: true,
        cloud: {
          url: cloudUrl,
          apiKey: 'sk-test',
          model: 'cloud-model',
          mode: via === 'cloud' ? 'preferred' : 'fallback',
        },
      },
    }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        names = (bodySchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}')).tools ?? []).map(
          (tool) => tool.function.name,
        );
        return url.startsWith(cloudUrl)
          ? Response.json({ usage: { prompt_tokens: 10 }, choices: [{ message: { content: 'ok' } }] })
          : Response.json({ prompt_eval_count: 10, message: { content: 'ok' } });
      },
    },
  });
  try {
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text } });
    return names;
  } finally {
    await app.close();
  }
}

const modulesOf = (names: string[]) => new Set(names.map((name) => name.split('_')[0]));

void test('A1: a calendar request adds every calendar action to the default set, local and cloud', async () => {
  for (const via of ['local', 'cloud'] as const) {
    const names = await offeredTools('domani alle 9 dentista', via);
    assert.ok(names.includes('calendar_addSeries') && names.includes('media_next'), via);
    assert.equal(modulesOf(names).has('system'), false, via);
  }
});

void test('A2: a request naming no module gets the default set, not every tool', async () => {
  const names = await offeredTools('fai qualcosa di carino', 'local');
  const modules = modulesOf(names);
  assert.ok(modules.has('pomodoro') && modules.has('audio') && modules.has('notes'));
  assert.equal(modules.has('system'), false);
  assert.equal(modules.has('theme'), false);
});

void test('A2: a request naming the PC still reaches the system actions', async () => {
  assert.ok((await offeredTools('spegni il pc', 'local')).includes('system_powerOff'));
});

void test('A3: an assistant false action is no assistant tool but stays in registry.list and MCP', async () => {
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
  try {
    // Even a request that names the module by name does not offer a flagged action.
    assert.equal((await offeredTools('theme', 'local')).includes('theme_save'), false);
    const listed = z
      .object({ result: z.object({ data: z.array(z.object({ path: z.string() })) }) })
      .parse((await app.inject('/trpc/registry.list')).json());
    assert.ok(listed.result.data.some((action) => action.path === 'theme.save'));
    const mcp = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    assert.ok(mcp.body.includes('theme_save'));
  } finally {
    await app.close();
  }
});

// Real turns from the history that lost their tool to the first version of the filter.
void test('a question naming Lavoro still offers the calendar reads', async () => {
  assert.ok((await offeredTools('Quando lavora Elsa questa settimana?', 'local')).includes('calendar_range'));
});

void test('a mail request also offers the Lavoro mail check', () => {
  const named = requestedModules('ci sono nuovi mail oggi per favore');
  assert.ok(offersPath(named, 'lavoro.mailCheck.run'));
  assert.ok(offersPath(named, 'mail.state'));
  assert.equal(offersPath(named, 'lavoro.edit'), false);
});

void test('overnight and sent-mail questions offer the Plan 210 reads', () => {
  assert.ok(offersPath(requestedModules('Stanotte ha girato la ricerca?'), 'lavoro.activity'));
  assert.ok(offersPath(requestedModules('Sono arrivati pareri?'), 'lavoro.activity'));
  assert.ok(offersPath(requestedModules('Guarda nelle inviate se ho la conferma'), 'mail.find'));
});

void test('what a person said names Relazioni; an order that says "detto" keeps the everyday controls', () => {
  assert.ok(requestedModules('Cosa mi aveva detto Nives?').has('relazioni'));
  assert.ok(requestedModules('aggiungi Ottone ai contatti').has('relazioni'));
  assert.equal(requestedModules('ti ho detto di mettere la musica').size, 0);
  assert.ok(offersPath(requestedModules('venerdì cena con Nives e Ottone'), 'calendar.add'));
});
