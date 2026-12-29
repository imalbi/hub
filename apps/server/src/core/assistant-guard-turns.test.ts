import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { configSchema } from './config.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { defineModule } from './module.ts';
import { protectedProcedure, router } from './trpc.ts';

const bodySchema = z.object({
  messages: z.array(z.object({ content: z.string().nullish() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});
const turnSchema = z.object({
  steps: z.array(z.object({ path: z.string(), status: z.string() })),
  text: z.string().optional(),
});

type Reply = { content: string; calls?: Array<{ name: string; arguments: Record<string, unknown> }> };

// One fake model: each chat request pops the next scripted reply and remembers the tool names it was offered.
function setup(replies: Reply[], asked: string[] = []) {
  const offered: string[][] = [];
  const executed = { raccogli: 0 };
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        lavoro: router({
          raccogli: protectedProcedure
            .meta({ label: 'Raccogli', description: 'Start a full job collection' })
            .mutation(() => {
              executed.raccogli += 1;
              return { ok: true };
            }),
        }),
      },
      fetch: async (_url, init) => {
        const body = bodySchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        asked.push(body.messages.at(-1)?.content ?? '');
        offered.push((body.tools ?? []).map((tool) => tool.function.name));
        const reply = replies.shift() ?? { content: '' };
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [
            {
              message: {
                content: reply.content,
                tool_calls: (reply.calls ?? []).map(({ name, arguments: args }) => ({
                  function: { name, arguments: args },
                })),
              },
            },
          ],
        });
      },
    },
  });
  async function ask(text: string) {
    const res = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text } });
    assert.equal(res.statusCode, 200, res.body);
    return turnSchema.parse(res.json().result.data);
  }
  return { app, ask, offered, executed };
}

void test('turn 63: "Ho aggiunto il colloquio" with no action is replaced', async (t) => {
  const { app, ask } = setup([{ content: 'Ho aggiunto il colloquio nel calendario.' }]);
  t.after(() => app.close());
  const answer = await ask('Aggiungi il colloquio con Vetrix domani alle 11:15');
  assert.deepEqual(answer.steps, []);
  assert.equal(answer.text, "Non l'ho fatto. Vuoi che lo faccia?");
});

void test('a proposal sentence with no proposal behind it is replaced, also after a read', async (t) => {
  const parrot = 'Ho preparato la proposta. Non è ancora salvata: controlla e tocca Aggiungi.';
  const { app, ask } = setup([
    { content: parrot },
    { content: parrot },
    { content: '', calls: [{ name: 'calendar_range', arguments: { from: '2026-12-14', to: '2026-12-14' } }] },
    { content: '' },
    { content: parrot },
  ]);
  t.after(() => app.close());
  assert.equal((await ask('Sposta il turno di Irma a venerdì')).text, "Non l'ho fatto. Vuoi che lo faccia?");
  assert.equal((await ask('Che impegni ho il 14 dicembre?')).text, "Non l'ho fatto. Vuoi che lo faccia?");
});

void test('turn 55: a real calendar read and its answer pass', async (t) => {
  const reply = 'Lunedì 14 dicembre hai un turno dalle 9:00 alle 13:30 con Elsa.';
  const { app, ask } = setup([
    { content: '', calls: [{ name: 'calendar_range', arguments: { from: '2026-12-14', to: '2026-12-14' } }] },
    { content: reply },
  ]);
  t.after(() => app.close());
  const answer = await ask('Che ho in agenda lunedì?');
  assert.deepEqual(
    answer.steps.map((step) => step.path),
    ['calendar.range'],
  );
  assert.equal(answer.text, reply);
});

void test('a plain refusal passes, even about a module domain', async (t) => {
  const { app, ask } = setup([{ content: 'Non so farlo.' }]);
  t.after(() => app.close());
  assert.equal((await ask('Aggiungi il colloquio al calendario')).text, 'Non so farlo.');
});

void test('probe 7 and 6: an answer about Hub data with no read is asked again, and reads this time', async (t) => {
  const { app, ask, offered } = setup([
    { content: 'Il dentista è alle 14:00.' },
    { content: '', calls: [{ name: 'calendar_range', arguments: { from: '2026-12-14', to: '2026-12-14' } }] },
    { content: 'Lunedì non hai il dentista.' },
    { content: 'Non ci sono candidature in attesa.' },
  ]);
  t.after(() => app.close());
  const answer = await ask('A che ora è il dentista?');
  assert.deepEqual(answer.steps, [{ path: 'calendar.range', status: 'done' }]);
  assert.equal(answer.text, 'Lunedì non hai il dentista.');
  assert.equal(offered.length, 3);
  // Asked again it says nothing: its first words are not passed off as checked.
  assert.equal((await ask('Quali sono le più vecchie candidature?')).text, 'Non ho controllato: chiedimelo di nuovo.');
});

void test('something that is not there may be repeated once the model was asked to look', async (t) => {
  const words = 'Non ho informazioni sulle partite.';
  const { app, ask, offered } = setup([{ content: words }, { content: words }]);
  t.after(() => app.close());
  assert.equal((await ask('Chi ha vinto ieri?')).text, words);
  assert.equal(offered.length, 2);
});

void test('a change claimed with no action gets one more try, which makes it', async (t) => {
  const { app, ask } = setup([
    { content: 'Ho aggiunto la nota.' },
    { content: '', calls: [{ name: 'notes_add', arguments: { text: 'Latte' } }] },
  ]);
  t.after(() => app.close());
  // "failed" only because no screen is connected here to confirm on.
  assert.deepEqual(
    (await ask('Aggiungi una nota: latte')).steps.map(({ path }) => path),
    ['notes.add'],
  );
});

void test('naming one module adds its actions and hides none of the everyday ones', async (t) => {
  const { app, ask, offered } = setup([{ content: 'Va bene.' }]);
  t.after(() => app.close());
  await ask('Metti qualcosa di tranquillo mentre guardo gli annunci');
  for (const name of ['lavoro_raccogli', 'media_next', 'calendar_add'])
    assert.equal(offered[0]?.includes(name), true, name);
  assert.equal(offered[0]?.includes('system_lock'), false);
});

void test('a refused read is corrected by the model, a refused command that runs at once is not offered again', async (t) => {
  const asked: string[] = [];
  const { app, ask, offered } = setup(
    [
      { content: '', calls: [{ name: 'calendar_range', arguments: { from: 'domani', to: '2026-12-14' } }] },
      { content: '', calls: [{ name: 'calendar_range', arguments: { from: '2026-12-14', to: '2026-12-14' } }] },
      { content: 'Giornata libera.' },
      { content: '', calls: [{ name: 'system_lock', arguments: { minutes: 10 } }] },
      { content: 'Non posso farlo tra dieci minuti.' },
    ],
    asked,
  );
  t.after(() => app.close());
  assert.equal((await ask('Che ho in agenda lunedì?')).text, 'Giornata libera.');
  assert.match(asked[1] ?? '', /Chiamata rifiutata \(from:/);
  const lock = await ask('blocca il pc tra dieci minuti');
  assert.deepEqual(lock.steps, []);
  assert.equal(lock.text, 'Non posso farlo tra dieci minuti.');
  assert.equal(offered[3]?.includes('system_lock'), true);
  assert.equal(offered[4]?.includes('system_lock'), false);
});

void test('after a read a change may follow in the same request, but nothing that runs at once is offered', async (t) => {
  const { app, ask, offered } = setup([
    { content: '', calls: [{ name: 'calendar_range', arguments: { from: '2026-12-14', to: '2026-12-14' } }] },
    // "None" is how models write a field they leave out.
    { content: '', calls: [{ name: 'calendar_add', arguments: { title: 'Cena', day: '2026-12-14', start: 'None' } }] },
  ]);
  t.after(() => app.close());
  const answer = await ask('Lunedì sera cena, se sono libero, e chiudi il pc');
  assert.deepEqual(
    answer.steps.map(({ path }) => path),
    ['calendar.range', 'calendar.add'],
  );
  assert.equal(offered[0]?.includes('system_lock'), true);
  assert.equal(offered[1]?.includes('system_lock'), false);
  assert.equal(offered[1]?.includes('calendar_add'), true);
});

void test('probe 5: a question never runs a mutation, and is not even offered one', async (t) => {
  const { app, ask, offered, executed } = setup([{ content: '', calls: [{ name: 'lavoro_raccogli', arguments: {} }] }]);
  t.after(() => app.close());
  const answer = await ask('Ci sono annunci nuovi domani che valgono la pena?');
  assert.equal(executed.raccogli, 0);
  assert.deepEqual(answer.steps, []);
  assert.equal(answer.text, 'Era una domanda: non ho cambiato nulla. Dimmi se vuoi che lo faccia.');
  assert.equal(offered[0]?.includes('lavoro_raccogli'), false);
  assert.equal(offered[0]?.includes('calendar_range'), true);
  const history = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(history[0].status, 'no_action');
});

void test('an imperative with the same mutation still runs it', async (t) => {
  const { app, ask, executed } = setup([{ content: '', calls: [{ name: 'lavoro_raccogli', arguments: {} }] }]);
  t.after(() => app.close());
  const answer = await ask('Raccogli i nuovi annunci');
  assert.equal(executed.raccogli, 1);
  assert.deepEqual(
    answer.steps.map((step) => step.path),
    ['lavoro.raccogli'],
  );
});

void test('turn 90: "Sì" to "Vuoi che lo faccia?" runs the request before it, not an invented answer', async (t) => {
  const { app, offered } = setup([
    { content: 'Ho collegato la mail di Vetrix al colloquio.' },
    { content: '' },
    { content: 'Ho trovato nelle inviate una mail con Vetrix.' },
  ]);
  t.after(() => app.close());
  async function ask(text: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text, conversationId: 'c-90' },
    });
    assert.equal(res.statusCode, 200, res.body);
    return turnSchema.parse(res.json().result.data);
  }
  assert.equal((await ask('Cerca nelle inviate vetrix')).text, "Non l'ho fatto. Vuoi che lo faccia?");
  const second = await ask('Sì');
  // The model again answered with no read: about mail, so it is not passed off as a finding.
  assert.equal(second.text, 'Non ho controllato: chiedimelo di nuovo.');
  // And it was offered the mail module again, as for the first request.
  assert.deepEqual(offered[2], offered[0]);
});

void test('"Sì" picks up the last request also when the conversation already had other turns', async (t) => {
  const asked: string[] = [];
  const { app } = setup(
    [
      { content: 'Ciao.' },
      { content: 'Ho aggiunto il colloquio nel calendario.' },
      { content: '' },
      { content: '', calls: [{ name: 'lavoro_raccogli', arguments: {} }] },
    ],
    asked,
  );
  t.after(() => app.close());
  async function ask(text: string) {
    const payload = { text, conversationId: 'c-later' };
    const res = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload });
    assert.equal(res.statusCode, 200, res.body);
    return turnSchema.parse(res.json().result.data);
  }
  await ask('Raccontami una barzelletta');
  assert.equal((await ask('Aggiungi il colloquio domani alle 11')).text, "Non l'ho fatto. Vuoi che lo faccia?");
  await ask('Sì');
  assert.equal(asked.at(-1), 'Aggiungi il colloquio domani alle 11');
});

void test('"Spegni il pc" with a field the model made up gets as far as the confirmation', async (t) => {
  const { app, ask } = setup([{ content: '', calls: [{ name: 'system_powerOff', arguments: { reason: 'spegni' } }] }]);
  t.after(() => app.close());
  const answer = await ask('Spegni il pc');
  // "failed" only because no screen is connected here to confirm on: refused, it would have no step at all.
  assert.deepEqual(answer.steps, [{ path: 'system.powerOff', status: 'failed' }]);
});

void test('a made-up field on an action without confirmation is still refused, in words the owner can use', async (t) => {
  const { app } = setup([{ content: '', calls: [{ name: 'system_lock', arguments: { minutes: 10 } }] }]);
  t.after(() => app.close());
  const res = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'blocca il pc tra dieci minuti' },
  });
  assert.deepEqual(res.json().result.data.steps, []);
  assert.equal(res.json().result.data.clarification, 'Non ho capito cosa devo fare. Me lo riscrivi in un altro modo?');
});

void test('an answer from outside Hub is passed on in the words of the model', async (t) => {
  // Asked to look first, as it names something Hub never told it, it says the same again.
  const words = 'La capitale del Portogallo è Lisbona.';
  const { app, ask } = setup([{ content: words }, { content: words }]);
  t.after(() => app.close());
  assert.equal((await ask('Qual è la capitale del Portogallo?')).text, 'La capitale del Portogallo è Lisbona.');
});

void test('the general chat passes a request to the specialist that asked for it, and answers in the same turn', async (t) => {
  const sent: Array<{ system: string; asked: string; tools: string[] }> = [];
  const replies = [
    { content: '', tool_calls: [{ function: { name: 'hub_handoff', arguments: { to: 'tutor' } } }] },
    { content: 'Zero gradi e 1 bar (gas.pdf, pagina 2).' },
  ];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testModules: [
        defineModule({
          name: 'tutor',
          specialist: { description: 'Materie', prompt: 'Sei il tutor.', handoff: 'questions about a subject.' },
          create: () => ({ router: router({}) }),
        }),
        defineModule({
          name: 'other',
          specialist: { description: 'Altro', prompt: 'Sei altro.' },
          create: () => ({ router: router({}) }),
        }),
      ],
      fetch: async (_url, init) => {
        const body = bodySchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        sent.push({
          system: body.messages[0]?.content ?? '',
          asked: body.messages.at(-1)?.content ?? '',
          tools: (body.tools ?? []).map((tool) => tool.function.name),
        });
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [{ message: replies.shift() }],
        });
      },
    },
  });
  t.after(() => app.close());
  const question = 'Quali sono le condizioni standard dei gas?';
  const res = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: question } });
  assert.equal(res.json().result.data.text, 'Zero gradi e 1 bar (gas.pdf, pagina 2).');
  assert.ok(sent[0]?.tools.includes('hub_handoff'));
  assert.match(sent[1]?.system ?? '', /^Sei il tutor\./);
  assert.equal(sent[1]?.asked, question);
  assert.equal(sent[1]?.tools.includes('hub_handoff'), false);
  const history = await app.inject({ method: 'GET', url: '/trpc/assistant.history' });
  assert.equal(history.json().result.data.length, 1);
});
