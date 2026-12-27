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

// The 2026-12-11 request: add the Vetrix interview to the calendar. The model plans calendar_add.
async function setup() {
  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  let pending: Array<{
    id: string;
    proposal: boolean;
    label: string;
    input: unknown;
    turnId: number | null;
    writer: string | null;
  }> = [];
  const plan = {
    title: 'Colloquio Vetrix',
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
  const ask = async (extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'Aggiungi il colloquio con Vetrix lunedì alle 11:15', ...extra },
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
    [['Colloquio Vetrix', '11:15']],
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
    { title: 'Colloquio Vetrix', day: '2026-12-14', start: '14:00' },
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

// Owner, 2026-12-22: two events in one sentence, then a correction of what was just saved.
async function conversation(replies: Array<Array<[string, Record<string, unknown>]>>) {
  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  let pending: Array<{ id: string; input: unknown }> = [];
  const bodies: Array<{
    max_tokens?: number;
    messages: Array<{ role: string; content: string; tool_calls?: unknown }>;
  }> = [];
  const bodySchema = z.object({
    max_tokens: z.number().optional(),
    messages: z.array(z.object({ role: z.string(), content: z.string(), tool_calls: z.unknown().optional() })),
  });
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      onConfirmations: (value) => {
        confirmations = value;
      },
      run: createFakeDesktop(),
      fetch: async (_url, init) => {
        bodies.push(bodySchema.parse(JSON.parse(z.string().parse(init?.body))));
        const calls = replies[bodies.length - 1] ?? [];
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: calls.map(([name, args]) => ({ function: { name, arguments: args } })),
              },
            },
          ],
        });
      },
    },
  });
  assert.ok(confirmations);
  const store = confirmations;
  store.subscribe((items) => {
    pending = items;
  });
  const answer = z.object({
    result: z.object({
      data: z.object({
        text: z.string().optional(),
        steps: z.array(z.object({ path: z.string(), status: z.string() })),
      }),
    }),
  });
  return {
    app,
    bodies,
    pending: () => pending,
    deny: () => store.deny(pending[0]?.id ?? ''),
    confirm: (index = 0, edited?: unknown) => store.confirm(pending[index]?.id ?? '', { kind: 'loopback' }, edited),
    ask: async (text: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/trpc/assistant.ask',
        payload: { text, conversationId: 'talk' },
      });
      return answer.parse(res.json()).result.data;
    },
    events: async () => eventsSchema.parse((await app.inject(calendarRange)).json()).result.data,
  };
}
const dinner = { title: 'Cena dai suoi', day: '2026-12-14', start: '19:30' };

void test('two events in one sentence are two proposals, each confirmed on its own', async (t) => {
  const talk = await conversation([
    [
      ['calendar_add', dinner],
      ['calendar_add', { title: 'Compleanno', day: '2026-12-14', start: '21:00' }],
    ],
  ]);
  t.after(() => talk.app.close());
  const reply = await talk.ask('Segna una cena lunedì alle 19:30 e il compleanno alle 21:00');
  assert.deepEqual(
    reply.steps.map((step) => step.status),
    ['awaiting confirmation', 'awaiting confirmation'],
  );
  assert.match(reply.text ?? '', /2 proposte/);
  assert.equal(talk.pending().length, 2);
  await talk.confirm(1);
  await talk.confirm(0);
  assert.deepEqual((await talk.events()).map((event) => event.title).toSorted(), ['Cena dai suoi', 'Compleanno']);
});

void test('an action that is not a proposal does not run while one waits', async (t) => {
  const talk = await conversation([
    [
      ['calendar_add', dinner],
      ['pomodoro_start', {}],
    ],
  ]);
  t.after(() => talk.app.close());
  const reply = await talk.ask('Segna la cena lunedì alle 19:30 e avvia un pomodoro');
  assert.deepEqual(
    reply.steps.map((step) => step.status),
    ['awaiting confirmation', 'skipped'],
  );
});

void test('after Aggiungi the model is told what was saved, edits included, with the id that corrects it', async (t) => {
  const talk = await conversation([[['calendar_add', dinner]], [['hub_answer', { text: 'Va bene.' }]]]);
  t.after(() => talk.app.close());
  await talk.ask('Segna una cena dai suoi lunedì alle 19:30');
  await talk.confirm(0, { ...dinner, start: '20:00' });
  await talk.ask('Chiamala solo Cenone');
  const told = talk.bodies[1]?.messages.filter((message) => message.role === 'tool').at(-1)?.content ?? '';
  assert.match(told, /Salvato/);
  assert.match(told, /"start":"20:00"/);
  assert.match(told, /calendar_update con id [0-9a-f-]{36}/);
  assert.doesNotMatch(told, /non è ancora salvata/i);
});

void test('a proposal nobody confirmed is told as waiting, with no id to change', async (t) => {
  const talk = await conversation([[['calendar_add', dinner]], [['hub_answer', { text: 'Va bene.' }]]]);
  t.after(() => talk.app.close());
  await talk.ask('Segna una cena dai suoi lunedì alle 19:30');
  await talk.ask('Chiamala solo Cenone');
  const told = talk.bodies[1]?.messages.filter((message) => message.role === 'tool').at(-1)?.content ?? '';
  assert.match(told, /non salvata/);
  assert.doesNotMatch(told, /calendar_update/);
});

void test('a proposal the owner put away is told as such, not as waiting', async (t) => {
  const talk = await conversation([[['calendar_add', dinner]], [['hub_answer', { text: 'Va bene.' }]]]);
  t.after(() => talk.app.close());
  await talk.ask('Segna una cena dai suoi lunedì alle 19:30');
  talk.deny();
  await talk.ask('Quando è la cena?');
  const told = talk.bodies[1]?.messages.filter((message) => message.role === 'tool').at(-1)?.content ?? '';
  assert.match(told, /annullata o scaduta/);
  assert.doesNotMatch(told, /in attesa/);
});

// Told as its own words, the local model copied the note again and again and never prepared the correction.
void test('an earlier proposal is told as a call with its result, never as a sentence of the model', async (t) => {
  const talk = await conversation([[['calendar_add', dinner]], [['hub_answer', { text: 'Va bene.' }]]]);
  t.after(() => talk.app.close());
  await talk.ask('Segna una cena dai suoi lunedì alle 19:30');
  await talk.ask('Scusa, alle 20');
  const told = talk.bodies[1]?.messages.slice(1) ?? [];
  assert.deepEqual(
    told.map(({ role }) => role),
    ['user', 'assistant', 'tool', 'user'],
  );
  assert.equal(told[1]?.content, '');
  assert.match(JSON.stringify(told[1]?.tool_calls), /calendar_add/);
});

const titles = (items: ReadonlyArray<{ input: unknown }>) =>
  items.map(({ input }) => z.object({ title: z.string(), start: z.string() }).parse(input));

for (const [words, next] of [
  ['Scusa, alle 20', { ...dinner, start: '20:00' }],
  ['Anzi, chiamala Cenone', { ...dinner, title: 'Cenone' }],
  ['Spostala alle 20', { ...dinner, start: '20:00' }],
  ['Puoi spostarla alle 20?', { ...dinner, start: '20:00' }],
  ['Puoi spostare alle 20?', { ...dinner, start: '20:00' }],
  ['Cambia orario, alle 20', { ...dinner, start: '20:00' }],
  ['No, sposta alle 20', { ...dinner, start: '20:00' }],
] as const)
  void test(`a correction takes the place of the waiting proposal: ${words}`, async (t) => {
    const talk = await conversation([[['calendar_add', dinner]], [['calendar_add', next]]]);
    t.after(() => talk.app.close());
    await talk.ask('Segna una cena dai suoi lunedì alle 19:30');
    await talk.ask(words);
    assert.deepEqual(titles(talk.pending()), [{ title: next.title, start: next.start }]);
  });

for (const [words, next] of [
  ['Anche martedì', { ...dinner, day: '2026-12-15' }],
  ['Scusa, anche martedì', { ...dinner, day: '2026-12-15' }],
  ['Scusa, ho pure la palestra alle 18', { title: 'Palestra', day: '2026-12-14', start: '18:00' }],
  ['No, è un altro impegno: palestra alle 18', { title: 'Palestra', day: '2026-12-14', start: '18:00' }],
] as const)
  void test(`another event leaves the waiting proposal alone: ${words}`, async (t) => {
    const talk = await conversation([[['calendar_add', dinner]], [['calendar_add', next]]]);
    t.after(() => talk.app.close());
    await talk.ask('Segna una cena dai suoi lunedì alle 19:30');
    await talk.ask(words);
    assert.equal(talk.pending().length, 2);
  });

void test('news that says "cambia" keeps the waiting all-day event of the same day', async (t) => {
  const vet = { title: 'Veterinario', day: '2026-12-18' };
  const tyres = { title: 'Cambio gomme', day: '2026-12-18' };
  const talk = await conversation([[['calendar_add', vet]], [['calendar_add', tyres]]]);
  t.after(() => talk.app.close());
  await talk.ask('Segna il veterinario venerdì');
  await talk.ask('Venerdì Amos cambia gomme');
  assert.equal(talk.pending().length, 2);
});

const shifts = (person: string, ...days: Array<[string, string, string]>) => ({
  person,
  days: days.map(([day, start, end]) => ({ day, start, end })),
});
const elsa = shifts('Elsa', ['2026-12-14', '07:00', '15:00'], ['2026-12-15', '07:00', '15:00']);

for (const [name, next, waiting] of [
  [
    'take the place of the waiting card',
    shifts('elsa', ['2026-12-14', '09:00', '13:00'], ['2026-12-15', '09:00', '17:00']),
    1,
  ],
  ['of one day only leave the card with more days', shifts('Elsa', ['2026-12-15', '09:00', '17:00']), 2],
  ['of another person leave it', shifts('Amos', ['2026-12-14', '09:00', '13:00'], ['2026-12-15', '09:00', '17:00']), 2],
] as const)
  void test(`new shifts ${name}, whatever the words`, async (t) => {
    const talk = await conversation([[['calendar_addShifts', elsa]], [['calendar_addShifts', next]]]);
    t.after(() => talk.app.close());
    await talk.ask('Elsa lunedì e martedì lavora');
    await talk.ask('Gli orari sono questi');
    assert.equal(talk.pending().length, waiting);
    assert.deepEqual(z.object({ days: z.unknown() }).parse(talk.pending().at(-1)?.input).days, next.days);
  });

void test('an event in the summary can be moved: its id is there and the change saves', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-12T10:00:00+01:00') });
  const change = { title: dinner.title, day: dinner.day, start: '20:30' };
  const moves: Array<Array<[string, Record<string, unknown>]>> = [];
  const talk = await conversation(moves);
  t.after(() => talk.app.close());
  await talk.app.inject({ method: 'POST', url: '/trpc/calendar.add', payload: dinner });
  moves.push([['hub_answer', { text: 'Ciao.' }]]);
  await talk.ask('Ciao');
  const id = /Cena dai suoi \[id ([0-9a-f-]{36})\]/.exec(talk.bodies[0]?.messages[0]?.content ?? '')?.[1] ?? '';
  assert.notEqual(id, '');
  moves.push([['calendar_update', { ...change, id }]]);
  await talk.ask('La cena slitta alle 20:30');
  await talk.confirm();
  assert.deepEqual(
    (await talk.events()).map((event) => event.start),
    ['20:30'],
  );
});

for (const [leftOut, steps] of [
  ['', [{ path: 'media.next', status: 'done' }]],
  ['none', [{ path: 'media.next', status: 'done' }]],
  ['tra dieci minuti', []],
] as const)
  void test(`a command with no input runs only with nothing left out: "${leftOut}"`, async (t) => {
    const talk = await conversation([[['media_next', { leftOut }]]]);
    t.after(() => talk.app.close());
    assert.deepEqual((await talk.ask('Questa canzone non mi piace')).steps, steps);
  });

void test('every local request has a length limit, so a model that repeats itself cannot hold the queue', async (t) => {
  const talk = await conversation([[['hub_answer', { text: 'Ciao.' }]]]);
  t.after(() => talk.app.close());
  await talk.ask('Ciao');
  assert.ok((talk.bodies[0]?.max_tokens ?? 0) > 0);
});

void test('a proposal names the message and the thread it was asked in', async (t) => {
  const { ask, pending, close } = await setup();
  t.after(close);
  const inChat = (await ask()).json().result.data;
  const inThread = (await ask({ specialist: 'calendar' })).json().result.data;
  assert.equal(typeof inChat.historyId, 'number');
  assert.deepEqual(
    pending().map(({ turnId, writer }) => ({ turnId, writer })),
    [
      { turnId: inChat.historyId, writer: null },
      { turnId: inThread.historyId, writer: 'calendar' },
    ],
  );
});
