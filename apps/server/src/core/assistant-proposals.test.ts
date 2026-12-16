import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { configSchema } from './config.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import type { createConfirmations } from './confirmations.ts';

const eventsSchema = z.object({
  result: z.object({ data: z.array(z.object({ title: z.string(), start: z.string().nullable() }).passthrough()) }),
});
const calendarRange =
  '/trpc/calendar.range?input=' + encodeURIComponent(JSON.stringify({ from: '2026-12-14', to: '2026-12-14' }));

// The 2026-12-11 request: add the Giesse interview to the calendar. The model plans calendar_add.
async function setup() {
  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  let pending: Array<{ id: string; proposal: boolean; label: string; input: unknown }> = [];
  const plan = {
    title: 'Colloquio Giesse',
    day: '2026-12-14',
    start: '11:15',
  };
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      onConfirmations: (value) => {
        confirmations = value;
      },
      run: createFakeDesktop(),
      fetch: async () =>
        Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            { message: { content: '', tool_calls: [{ function: { name: 'calendar_add', arguments: plan } }] } },
          ],
        }),
    },
  });
  assert.ok(confirmations);
  const unsubscribe = confirmations.subscribe((items) => {
    pending = items;
  });
  const ask = async () =>
    app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'Aggiungi il colloquio con Giesse lunedì alle 11:15' },
    });
  const events = async () => eventsSchema.parse((await app.inject(calendarRange)).json()).result.data;
  return {
    app,
    ask,
    events,
    confirmations,
    pending: () => pending,
    close: async () => {
      unsubscribe();
      await app.close();
    },
  };
}

void test('195 C: an assistant calendar.add is a proposal; nothing is saved before Aggiungi', async (t) => {
  const { ask, events, confirmations, pending, close } = await setup();
  t.after(close);
  const res = await ask();
  const data = res.json().result.data;
  assert.equal(data.steps[0].status, 'awaiting confirmation');
  assert.match(data.text, /Non è ancora salvat/);
  assert.equal(pending().length, 1);
  assert.equal(pending()[0]?.proposal, true);
  assert.equal(pending()[0]?.label, 'Aggiungi evento');
  assert.deepEqual((await events()).length, 0);
  await confirmations.confirm(pending()[0]?.id ?? '', { kind: 'loopback' });
  const saved = await events();
  assert.deepEqual(
    saved.map((event) => [event.title, event.start]),
    [['Colloquio Giesse', '11:15']],
  );
});

void test('195 C: an edited time is validated and saved on Aggiungi', async (t) => {
  const { ask, events, confirmations, pending, close } = await setup();
  t.after(close);
  await ask();
  const id = pending()[0]?.id ?? '';
  await assert.rejects(
    confirmations.confirm(id, { kind: 'loopback' }, { title: 'x', day: '2026-12-14', start: '25:99' }),
    {
      code: 'BAD_REQUEST',
    },
  );
  assert.equal(pending().length, 1);
  await confirmations.confirm(
    id,
    { kind: 'loopback' },
    { title: 'Colloquio Giesse', day: '2026-12-14', start: '14:00' },
  );
  assert.deepEqual(
    (await events()).map((event) => event.start),
    ['14:00'],
  );
});

void test('195 C: Annulla leaves nothing', async (t) => {
  const { ask, events, confirmations, pending, close } = await setup();
  t.after(close);
  await ask();
  confirmations.deny(pending()[0]?.id ?? '');
  assert.equal((await events()).length, 0);
});

void test('195 C: the same action called directly (as MCP does) still runs at once', async (t) => {
  const { app, events, close } = await setup();
  t.after(close);
  const direct = await app.inject({
    method: 'POST',
    url: '/trpc/calendar.add',
    payload: { title: 'Diretto', day: '2026-12-14' },
  });
  assert.equal(direct.statusCode, 200);
  assert.deepEqual(
    (await events()).map((event) => event.title),
    ['Diretto'],
  );
});

// Owner, 2026-12-11 (choice A): a spoken reminder with no screen connected still saves the Post-it; other proposals
// still need a screen to confirm on.
async function unattended(tool: string, args: Record<string, unknown>) {
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async () =>
        Response.json({
          usage: { prompt_tokens: 100 },
          choices: [{ message: { content: '', tool_calls: [{ function: { name: tool, arguments: args } }] } }],
        }),
    },
  });
  const res = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'Ricordami domani di chiamare il dentista' },
  });
  const steps = z.object({
    result: z.object({ data: z.object({ steps: z.array(z.object({ status: z.string() }).passthrough()) }) }),
  });
  return { app, steps: steps.parse(res.json()).result.data.steps };
}

void test('195 A choice: with no screen connected an assistant Post-it is saved at once', async (t) => {
  const { app, steps } = await unattended('notes_add', { text: 'Chiamare il dentista' });
  t.after(() => app.close());
  assert.equal(steps[0]?.status, 'done');
  const notes = z.object({ result: z.object({ data: z.array(z.object({ text: z.string() }).passthrough()) }) });
  const open = notes.parse((await app.inject('/trpc/notes.open')).json()).result.data;
  assert.deepEqual(
    open.map((note) => note.text),
    ['Chiamare il dentista'],
  );
});

void test('195 A choice: with no screen connected a calendar proposal still saves nothing', async (t) => {
  const { app, steps } = await unattended('calendar_add', { title: 'Dentista', day: '2026-12-14', start: '10:00' });
  t.after(() => app.close());
  assert.equal(steps[0]?.status, 'failed');
  const saved = eventsSchema.parse((await app.inject(calendarRange)).json()).result.data;
  assert.equal(saved.length, 0);
});
