import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { openDb, type Db } from '../../db/index.ts';
import { buildCoreContextLines } from './context.ts';
import { createCalendar } from './calendar.ts';
import { createNotes } from '../notes/notes.ts';
import { buildServer } from '../../server.ts';
import { createFakeDesktop } from '../../testing/fake-desktop.ts';
import { createDeviceSockets } from '../../core/auth.ts';
import { buildAssistantContextSummary, MAX_CONTEXT_SUMMARY_CHARS } from '../../core/assistant-context.ts';
import { claimBlockedText, notCheckedText } from '../../core/assistant-guard.ts';
import { configSchema } from '../../core/config.ts';
import { createFiles } from '../../core/files.ts';
import { createJobRunner } from '../../core/jobs.ts';
import { localUrl } from '../../core/llm-http.ts';
import { streamSpawn } from '../../core/exec.ts';
import { protectedProcedure, router, type Context } from '../../core/trpc.ts';

process.env.NODE_ENV = 'test';

function makeContext(db: Db): Context {
  return {
    db,
    run: createFakeDesktop(),
    jobs: createJobRunner(db, streamSpawn, 1),
    config: configSchema.parse({}),
    files: createFiles(),
    client: { kind: 'loopback' },
    remoteAddress: '127.0.0.1',
    sockets: createDeviceSockets(),
    restart: () => false,
  };
}

void test('buildAssistantContextSummary includes 7-day owner + showToday calendar, open post-its, and optional module reads', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());

  const now = new Date(2026, 11, 14, 10, 0);
  const calendar = createCalendar(db, () => now);
  calendar.add(
    { title: 'Turno Leti', day: '2026-12-15', start: '09:00', end: '13:30', kind: 'shift', person: 'Leti' },
    'manual',
  );
  calendar.add(
    { title: 'Evento nascosto', day: '2026-12-15', start: '10:00', kind: 'event', person: 'Altro' },
    'manual',
  );
  const people = calendar.people();
  const leti = people.find((person) => person.name === 'Leti');
  const altro = people.find((person) => person.name === 'Altro');
  assert.ok(leti && altro);
  calendar.updatePerson(leti.id, { showToday: true });
  calendar.updatePerson(altro.id, { showToday: false });

  calendar.add({ title: 'Dentista', day: '2026-12-16', start: '15:00', kind: 'event' }, 'manual');
  calendar.add({ title: 'Troppo lontano', day: '2026-12-25', start: '11:00', kind: 'event' }, 'manual');

  const notesStore = createNotes(db, () => now);
  await notesStore.add({ text: 'Comprare latte', forDay: '2026-12-14' }, 'manual');
  const removed = await notesStore.add({ text: 'Nota rimossa', forDay: '2026-12-14' }, 'manual');
  await notesStore.setRemoved(removed.id, true);

  const testRouter = router({
    study: router({
      today: protectedProcedure.query(() => ({
        dayOff: false,
        blocks: [{ subject: 'Analisi', title: 'Integrali', minutes: 45, done: false }],
      })),
    }),
    lavoro: router({
      mailCheck: router({
        todos: protectedProcedure.query(() => [
          { subject: 'Colloquio', sender: 'HR', ask: 'Confermare fascia oraria', deadline: null },
        ]),
      }),
    }),
  });

  const summary = await buildAssistantContextSummary({
    router: testRouter,
    ctx: makeContext(db),
    availablePaths: new Set(['study.today', 'lavoro.mailCheck.todos']),
    coreContext: () => buildCoreContextLines(db, now),
  });

  assert.match(summary, /2026-12-15 09:00-13:30: Turno Leti \(Leti\)/);
  assert.match(summary, /2026-12-16 15:00: Dentista/);
  assert.equal(summary.includes('Evento nascosto'), false);
  assert.equal(summary.includes('Troppo lontano'), false);
  assert.match(summary, /Comprare latte/);
  assert.equal(summary.includes('Nota rimossa'), false);
  assert.match(summary, /Analisi: Integrali \(45 min\)/);
  assert.match(summary, /HR: Confermare fascia oraria \(Colloquio\)/);
});

void test('buildAssistantContextSummary ignores failing optional module reads and caps length at line boundaries', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());

  const now = new Date(2026, 11, 14, 10, 0);
  const calendar = createCalendar(db, () => now);
  for (let i = 0; i < 30; i += 1) {
    calendar.add(
      {
        title: `Appuntamento molto lungo numero ${i} ${'dettagli '.repeat(12)}`,
        day: '2026-12-15',
        start: '09:00',
        kind: 'event',
      },
      'manual',
    );
  }

  const failingRouter = router({
    study: router({
      today: protectedProcedure.query(() => {
        throw new Error('module unavailable');
      }),
    }),
  });

  const summary = await buildAssistantContextSummary({
    router: failingRouter,
    ctx: makeContext(db),
    availablePaths: new Set(['study.today']),
    coreContext: () => buildCoreContextLines(db, now),
  });

  assert.ok(summary.length > 0);
  assert.ok(summary.length <= MAX_CONTEXT_SUMMARY_CHARS);
  assert.equal(summary.includes('Studio oggi'), false);
});

const chatBodySchema = z.object({
  tool_choice: z.unknown().optional(),
  messages: z.array(z.object({ role: z.string(), content: z.string().optional() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});

void test('A1: "Che ho domani?" answers from dated summary without tools when scheduled and when empty', async (t) => {
  const seenBodies: Array<z.infer<typeof chatBodySchema>> = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (_url, init) => {
        const body = chatBodySchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        seenBodies.push(body);
        const systemContent = body.messages[0]?.content ?? '';
        const tomorrowDate = new Date(Date.now() + 86_400_000);
        const tomorrowIso = [
          tomorrowDate.getFullYear(),
          String(tomorrowDate.getMonth() + 1).padStart(2, '0'),
          String(tomorrowDate.getDate()).padStart(2, '0'),
        ].join('-');
        const reply = systemContent.includes('Visita medica')
          ? `Domani (${tomorrowIso}) hai Visita medica alle 10:30.`
          : 'Domani non hai nessun impegno in agenda.';
        return Response.json({
          usage: { prompt_tokens: 150 },
          choices: [
            {
              message: {
                content: '',
                tool_calls: [{ function: { name: 'hub_answer', arguments: { text: reply } } }],
              },
            },
          ],
        });
      },
    },
  });
  t.after(() => app.close());

  const emptyRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'Che ho domani?' },
  });
  assert.equal(emptyRes.statusCode, 200, emptyRes.body);
  const emptyData = emptyRes.json().result.data;
  assert.deepEqual(emptyData.steps, []);
  assert.equal(emptyData.text, 'Domani non hai nessun impegno in agenda.');
  assert.match(seenBodies[0]?.messages[0]?.content ?? '', /Dati attuali di Hub:/);
  assert.match(seenBodies[0]?.messages[0]?.content ?? '', /Nessun impegno nei prossimi 7 giorni/);

  const tomorrow = new Date(Date.now() + 86_400_000);
  const tomorrowIso = [
    tomorrow.getFullYear(),
    String(tomorrow.getMonth() + 1).padStart(2, '0'),
    String(tomorrow.getDate()).padStart(2, '0'),
  ].join('-');
  await app.inject({
    method: 'POST',
    url: '/trpc/calendar.add',
    payload: { title: 'Visita medica', day: tomorrowIso, start: '10:30', kind: 'event' },
  });

  const busyRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'Che ho domani?' },
  });
  assert.equal(busyRes.statusCode, 200, busyRes.body);
  const busyData = busyRes.json().result.data;
  assert.deepEqual(busyData.steps, []);
  assert.match(busyData.text, /Visita medica alle 10:30/);
  assert.match(seenBodies[1]?.messages[0]?.content ?? '', /Visita medica/);
});

void test('A2: planning sends tool_choice required and hub_answer, rejects plain free text, keeps followUp and claim guard', async (t) => {
  const seenRequests: Array<{ url: string; body: z.infer<typeof chatBodySchema> }> = [];
  let mode: 'free_text' | 'answer_followup' | 'answer_claim' | 'read_tool' = 'free_text';
  let readTurn = 0;

  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true, model: 'local:qwen4-35b-a3b-compact' } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body = chatBodySchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        seenRequests.push({ url, body });

        if (mode === 'free_text') {
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [{ message: { content: 'Invento una risposta libera senza tool.' } }],
          });
        }
        if (mode === 'answer_followup') {
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      function: {
                        name: 'hub_answer',
                        arguments: JSON.stringify({
                          text: 'Nessun evento in programma.\nSEGUITO: Aggiungilo domani',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (mode === 'answer_claim') {
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      function: {
                        name: 'hub_answer',
                        arguments: JSON.stringify({ text: 'Ho aggiunto la nota.' }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        readTurn += 1;
        if (readTurn === 1) {
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      function: {
                        name: 'calendar_range',
                        arguments: JSON.stringify({ from: '2026-12-14', to: '2026-12-14' }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        const encoder = new TextEncoder();
        const sse = [
          'data: {"choices":[{"delta":{"content":"Oggi non hai impegni in calendario."}}]}',
          '',
          'data: {"choices":[],"usage":{"prompt_tokens":120}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(sse));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      },
    },
  });
  t.after(() => app.close());

  const freeRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'ciao come va?' },
  });
  assert.equal(freeRes.statusCode, 200, freeRes.body);
  assert.equal(freeRes.json().result.data.text, notCheckedText);
  assert.equal(seenRequests[0]?.url, localUrl);
  assert.equal(seenRequests[0]?.body.tool_choice, 'required');
  assert.ok(seenRequests[0]?.body.tools?.some((tool) => tool.function.name === 'hub_answer'));

  mode = 'answer_followup';
  const answerRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'che ho in programma?' },
  });
  assert.equal(answerRes.statusCode, 200, answerRes.body);
  assert.equal(answerRes.json().result.data.text, 'Nessun evento in programma.');
  assert.equal(answerRes.json().result.data.followUp, 'Aggiungilo domani');

  mode = 'answer_claim';
  const claimRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'aggiungi una nota' },
  });
  assert.equal(claimRes.statusCode, 200, claimRes.body);
  assert.equal(claimRes.json().result.data.text, claimBlockedText);
  assert.equal(claimRes.json().result.data.followUp, undefined);

  mode = 'read_tool';
  const readRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'che ho oggi in calendario?' },
  });
  assert.equal(readRes.statusCode, 200, readRes.body);
  assert.equal(readRes.json().result.data.text, 'Oggi non hai impegni in calendario.');
  assert.deepEqual(
    readRes.json().result.data.steps.map((step: { path: string }) => step.path),
    ['calendar.range'],
  );

  const history = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(history[0].status, 'success');
  assert.equal(history[1].status, 'no_action');
  assert.equal(history[2].status, 'answered');
  assert.equal(history[2].followUp, 'Aggiungilo domani');
  assert.equal(history[3].status, 'no_action');
});
