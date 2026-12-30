import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from './core/config.ts';
import { defineModule } from './core/module.ts';
import { protectedProcedure, router } from './core/trpc.ts';
import { localDay } from './core/day.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { TEST_NOW } from './testing/test-clock.ts';

process.env.NODE_ENV = 'test';

type Reply = { name: string; arguments: object } | string;
const answer = (text: string): Reply => text;
const sentSchema = z.object({
  messages: z.array(z.object({ content: z.string().nullish() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).default([]),
});

/** `extra` is a module with one private field, one read action and a specialist, all quoting "Savina". */
const extra = defineModule({
  name: 'extra',
  personalData: { label: 'Rubrica', holds: 'Persone di prova' },
  config: z
    .object({
      accounts: z.array(z.string()).optional().meta({ title: 'Account letti', privacy: true }),
      days: z.number().int().min(1).optional().meta({ title: 'Giorni', privacy: true }),
      key: z.string().optional().meta({ title: 'Chiave', privacy: true, secret: true }),
      other: z.string().optional().meta({ title: 'Altro' }),
    })
    .optional(),
  specialist: {
    description: 'Persone',
    prompt: 'Specialista.',
    context: () => 'Savina',
    handoff: 'questions on people.',
  },
  create: () => ({
    router: router({
      people: protectedProcedure
        .meta({ label: 'Persone', description: 'Read people', assistantRead: true })
        .query(() => ['Savina']),
    }),
  }),
});

async function setup(t: TestContext, stored: Record<string, unknown> = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: TEST_NOW });
  const dir = await mkdtemp(join(tmpdir(), 'hub-assistant-privacy-'));
  const configPath = join(dir, 'config.json');
  const file = { assistant: { enabled: true }, ...stored };
  await writeFile(configPath, JSON.stringify(file));
  const sent: Array<{ text: string; tools: string[] }> = [];
  const replies: Reply[] = [];
  let restarts = 0;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse(file),
    settings: { configPath, onRestart: () => void restarts++ },
    deps: {
      run: createFakeDesktop(),
      testModules: [extra],
      fetch: async (_url, init) => {
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        const { tools } = sentSchema.parse(JSON.parse(raw));
        sent.push({ text: raw, tools: tools.map((tool) => tool.function.name) });
        const reply = replies.shift() ?? answer('Ok.');
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message:
                typeof reply === 'string' ? { content: reply } : { content: '', tool_calls: [{ function: reply }] },
            },
          ],
        });
      },
    },
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const post = async (path: string, payload: object = {}) => {
    const res = await app.inject({ method: 'POST', url: `/trpc/${path}`, payload });
    return { status: res.statusCode, data: res.json().result?.data, error: res.json().error };
  };
  const get = async (path: string) => (await app.inject(`/trpc/${path}`)).json().result.data;
  const close = (closedToAssistant: string[]) => {
    // Advance past the turn's startedAt because recentContextTurns uses gte(startedAt, changedAt).
    t.mock.timers.tick(1);
    return post('settings.savePrivacy', { closedToAgents: [], closedToAssistant, fields: [] });
  };
  const today = localDay(TEST_NOW);
  await post('notes.add', { text: 'Chiamare Ottavia', forDay: today });
  await post('calendar.add', { title: 'Visita di prova', day: today, start: '10:00' });
  return { post, get, close, sent, replies, configPath, restarts: () => restarts };
}

void test('B1: a closed module is in neither the summary, the tools nor the handoffs of a turn', async (t) => {
  const { post, sent } = await setup(t, { privacy: { closedToAssistant: ['notes', 'extra'] } });
  await post('assistant.ask', { text: 'Cosa ho oggi e quali note ho aperte?' });
  assert.equal(sent.length, 1);
  assert.match(sent[0]?.text ?? '', /Visita di prova/);
  assert.doesNotMatch(sent[0]?.text ?? '', /Ottavia|Savina/);
  assert.ok(sent[0]?.tools.includes('hub_closedModule'));
  assert.equal(
    sent[0]?.tools.some((name) => /^(notes|extra)_|handoff/.test(name)),
    false,
  );
  assert.match(sent[0]?.text ?? '', /extra = Rubrica \(Persone di prova\)/);
});

void test('B1: with nothing closed the same turn carries them and no closed-module tool', async (t) => {
  const { post, sent } = await setup(t);
  await post('assistant.ask', { text: 'Cosa ho oggi e quali note ho aperte?' });
  assert.match(sent[0]?.text ?? '', /Ottavia/);
  assert.ok(sent[0]?.tools.includes('hub_handoff'));
  assert.equal(sent[0]?.tools.includes('hub_closedModule'), false);
});

void test('B1: an earlier answer that quoted the module is not sent again after the closing', async (t) => {
  const { post, close, sent, replies } = await setup(t);
  replies.push(answer('Devi chiamare Ottavia.'));
  const conversationId = 'prova-1';
  await post('assistant.ask', { text: 'Che note ho?', conversationId });
  await post('assistant.ask', { text: 'E poi?', conversationId });
  assert.match(sent[1]?.text ?? '', /Devi chiamare Ottavia/);
  assert.equal((await close(['notes'])).data.ok, true);
  await post('assistant.ask', { text: 'E poi?', conversationId });
  assert.doesNotMatch(sent[2]?.text ?? '', /Ottavia/);
});

void test(
  'A2: with a long history, turns older than privacy.changedAt are never sent',
  { timeout: 15_000 },
  async (t) => {
    const { post, close, sent, replies } = await setup(t);
    const conversationId = 'prova-lunga';
    for (let i = 1; i <= 15; i += 1) {
      replies.push(answer(`Dettaglio segreto ${i} di Ottavia.`));
      await post('assistant.ask', { text: `vecchio-${i}`, conversationId });
    }
    assert.match(sent[14]?.text ?? '', /"vecchio-1"/);
    assert.equal((await close(['notes'])).data.ok, true);
    replies.push(answer('Ecco cosa hai chiesto dopo.'));
    await post('assistant.ask', { text: 'nuovo-1', conversationId });
    const afterClose = sent[15]?.text ?? '';
    assert.doesNotMatch(afterClose, /vecchio-\d+|Ottavia/);
    assert.match(afterClose, /nuovo-1/);
  },
);

void test('B1: a closed specialist answers without calling a model', async (t) => {
  const { post, sent } = await setup(t, { privacy: { closedToAssistant: ['extra'] } });
  const { data } = await post('assistant.ask', { text: 'Chi conosco?', specialist: 'extra' });
  assert.equal(sent.length, 0);
  assert.equal(data.closedModule, 'extra');
  assert.match(data.text, /^Il modulo Rubrica è chiuso alla chat/);
});

void test('B1: the Calendario specialist and the Brief leave out closed Post-it; the Brief still lists them', async (t) => {
  const { post, sent, replies } = await setup(t, { privacy: { closedToAssistant: ['notes'] } });
  await post('assistant.ask', { text: 'Cosa ho oggi?', specialist: 'calendar' });
  replies.push(JSON.stringify({ bullets: ['Alle 10:00 visita di prova.'] }));
  const brief = (await post('calendar.brief.refresh')).data;
  assert.equal(sent.length, 2);
  for (const { text } of sent) {
    assert.match(text, /Visita di prova/);
    assert.doesNotMatch(text, /Ottavia/);
  }
  assert.deepEqual(brief.bullets, ['Alle 10:00 visita di prova.', 'Chiamare Ottavia']);
});

void test('B2: asking about a closed module gives the fixed sentence', async (t) => {
  const { post, replies } = await setup(t, { privacy: { closedToAssistant: ['extra'] } });
  replies.push({ name: 'hub_closedModule', arguments: { module: 'extra' } });
  const { data } = await post('assistant.ask', { text: 'Cosa mi aveva detto Savina?' });
  assert.equal(data.closedModule, 'extra');
  assert.match(data.text, /Rubrica è chiuso alla chat/);
  assert.deepEqual(data.steps, []);
  replies.push({ name: 'hub_closedModule', arguments: { module: 'calendar' } });
  assert.equal((await post('assistant.ask', { text: 'E domani?' })).data.closedModule, undefined);
});

void test('the owner still reads and writes a module closed to the chat', async (t) => {
  const { get, post } = await setup(t, { privacy: { closedToAssistant: ['notes', 'extra'] } });
  assert.equal((await post('notes.add', { text: 'Altra' })).status, 200);
  assert.deepEqual(await get('extra.people'), ['Savina']);
});

void test('the page saves switches and module fields in one write and one restart', async (t) => {
  const stored = { extra: { accounts: ['uno'], key: 'segreta', other: 'resta' } };
  const { get, post, configPath, restarts } = await setup(t, stored);
  const page = await get('settings.privacy');
  const row = page.modules.find(({ name }: { name: string }) => name === 'extra');
  assert.deepEqual(row.fields, [['accounts'], ['days']]);
  assert.deepEqual(row.value, { accounts: ['uno'] });
  assert.equal(row.holds, 'Persone di prova');
  assert.doesNotMatch(JSON.stringify(page), /segreta|resta/);

  const before = await readFile(configPath, 'utf8');
  const save = (fields: object[], closed: string[] = ['extra']) =>
    post('settings.savePrivacy', { closedToAgents: closed, closedToAssistant: ['notes'], fields });
  const refused = await save([{ module: 'extra', path: ['days'], value: 0 }]);
  assert.equal(refused.status, 422);
  const [issue] = refused.error.data.issues;
  assert.deepEqual([issue.module, issue.path], ['extra', ['days']]);
  assert.equal((await save([], ['sconosciuto'])).status, 422);
  assert.equal((await save([{ module: 'extra', path: ['key'], value: 'x' }])).status, 400);
  assert.equal((await save([{ module: 'extra', path: ['other'], value: 'x' }])).status, 400);
  assert.equal(await readFile(configPath, 'utf8'), before);

  assert.equal((await save([{ module: 'extra', path: ['days'], value: 7 }])).data.ok, true);
  assert.equal(restarts(), 1);
  const after = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(after.extra, { ...stored.extra, days: 7 });
  assert.deepEqual(after.mcp.closedModules, ['extra']);
  assert.deepEqual(after.privacy.closedToAssistant, ['notes']);
  assert.ok(after.privacy.changedAt > 0);
});
