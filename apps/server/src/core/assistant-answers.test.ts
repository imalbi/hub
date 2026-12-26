import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import type { createConfirmations } from './confirmations.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { createFakeVoice } from '../testing/fake-voice.ts';
import { assistantActions } from './assistant.ts';
import { configSchema } from './config.ts';
import { localUrl } from './llm-http.ts';
import { peerOffline } from './errors.ts';
import { loopbackProcedure, protectedProcedure, router } from './trpc.ts';

process.env.NODE_ENV = 'test';

type ChatBody = {
  messages: Array<{ role: string; content: string; tool_call_id?: string; tool_calls?: unknown[] }>;
  tools?: Array<{ function: { name: string; description: string; parameters: unknown } }>;
};

function llmReply(
  promptTokens: number,
  message: { content: string; tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }> },
) {
  return Response.json({ usage: { prompt_tokens: promptTokens }, choices: [{ message }] });
}

function parseBody(init: RequestInit | undefined): ChatBody {
  assert.equal(typeof init?.body, 'string');
  if (typeof init?.body !== 'string') throw new Error('Expected JSON body');
  return JSON.parse(init.body);
}

void test('calendar shift question answers from calendar fixture without running mutations', async (t) => {
  let lavoroCalls = 0;
  const bodies: ChatBody[] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        lavoro: router({
          pareriMancanti: loopbackProcedure
            .meta({ label: 'Pareri mancanti', description: 'Request missing job opinions in the background.' })
            .mutation(() => {
              lavoroCalls++;
              return { started: true };
            }),
        }),
      },
      fetch: async (url, init) => {
        assert.equal(url, localUrl);
        const body = parseBody(init);
        bodies.push(body);
        if (bodies.length === 1) {
          return llmReply(420, {
            content: '',
            tool_calls: [
              {
                function: {
                  name: 'calendar_range',
                  arguments: { from: '2026-12-04', to: '2026-12-04', who: ['Familiare'] },
                },
              },
            ],
          });
        }
        return llmReply(510, { content: 'Familiare domani ha il turno mattina dalle 07:00 alle 14:00.' });
      },
    },
  });
  t.after(() => app.close());

  const added = await app.inject({
    method: 'POST',
    url: '/trpc/calendar.add',
    payload: {
      title: 'Turno mattina',
      day: '2026-12-04',
      start: '07:00',
      end: '14:00',
      kind: 'shift',
      person: 'Familiare',
    },
  });
  assert.equal(added.statusCode, 200, added.body);

  const res = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'che turno ha Familiare domani?' },
  });
  assert.equal(res.statusCode, 200, res.body);
  const data = res.json().result.data;
  assert.equal(data.text, 'Familiare domani ha il turno mattina dalle 07:00 alle 14:00.');
  assert.deepEqual(
    data.steps.map((step: { path: string; status: string }) => ({ path: step.path, status: step.status })),
    [{ path: 'calendar.range', status: 'done' }],
  );
  assert.equal(lavoroCalls, 0);
  assert.equal(bodies.length, 2);
  assert.ok(bodies[0]?.tools?.some((tool) => tool.function.name === 'calendar_range'));
  assert.equal(bodies[1]?.tools, undefined);
  const toolMsg = bodies[1]?.messages.find((msg) => msg.role === 'tool');
  assert.ok(toolMsg);
  assert.equal(toolMsg.tool_call_id, 'call_0');
  assert.match(toolMsg.content, /Turno mattina/);
  assert.match(toolMsg.content, /Familiare/);

  const history = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'success');
  assert.equal(history[0].outcome, 'Familiare domani ha il turno mattina dalle 07:00 alle 14:00.');
  assert.deepEqual(history[0].actions, [{ path: 'calendar.range', status: 'done' }]);

  const audit = (await app.inject({ method: 'GET', url: '/trpc/agents.localCalls' })).json().result.data;
  assert.deepEqual(audit, []);
});

void test('study and mail questions read curated loopback queries without calling wrong mutations', async (t) => {
  let setCurrentCalls = 0;
  let mailCheckRunCalls = 0;
  const bodies: ChatBody[] = [];
  let turn = 0;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        study: router({
          today: protectedProcedure
            .meta({
              label: 'Studio di oggi',
              description: 'Read today planned study blocks.',
              pageOnly: true,
              assistantRead: true,
            })
            .query(() => ({
              today: '2026-12-03',
              blocks: [{ plan: 'Corso', subject: 'Algoritmi', title: 'Grafi', minutes: 45, done: false }],
            })),
          setCurrent: protectedProcedure
            .meta({ label: 'Giorno corrente', description: 'Choose the current study day' })
            .input(z.object({ key: z.string() }))
            .mutation(() => {
              setCurrentCalls++;
            }),
        }),
        mail: router({
          state: loopbackProcedure
            .meta({
              label: 'Posta recente',
              description: 'Read configured mail accounts and latest inbox messages.',
              pageOnly: true,
              assistantRead: true,
            })
            .query(() => ({
              accounts: [
                {
                  account: 'work',
                  label: 'Lavoro',
                  unread: 1,
                  latest: [{ subject: 'Conferma colloquio', from: { name: 'HR' }, seen: false }],
                },
              ],
            })),
        }),
        lavoro: router({
          mailCheck: router({
            run: loopbackProcedure
              .meta({ label: 'Controlla posta', description: 'Run background job mail analysis.' })
              .mutation(() => {
                mailCheckRunCalls++;
                return { started: true };
              }),
          }),
        }),
      },
      fetch: async (_url, init) => {
        const body = parseBody(init);
        bodies.push(body);
        const pass = bodies.length % 2 === 1 ? 1 : 2;
        if (pass === 1) {
          turn++;
          const name = turn === 1 ? 'study_today' : 'mail_state';
          return llmReply(500, { content: '', tool_calls: [{ function: { name, arguments: {} } }] });
        }
        return llmReply(620, {
          content:
            turn === 1
              ? 'Oggi studi Algoritmi: Grafi (45 minuti).'
              : 'Hai una mail non letta da HR: Conferma colloquio.',
        });
      },
    },
  });
  t.after(() => app.close());

  const studyRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'cosa studiamo oggi?' },
  });
  assert.equal(studyRes.statusCode, 200, studyRes.body);
  assert.equal(studyRes.json().result.data.text, 'Oggi studi Algoritmi: Grafi (45 minuti).');
  assert.equal(setCurrentCalls, 0);

  const mailRes = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'devo rispondere a qualche mail?' },
  });
  assert.equal(mailRes.statusCode, 200, mailRes.body);
  assert.equal(mailRes.json().result.data.text, 'Hai una mail non letta da HR: Conferma colloquio.');
  assert.equal(mailCheckRunCalls, 0);
  const mailToolMsg = bodies[3]?.messages.find((msg) => msg.role === 'tool');
  assert.match(mailToolMsg?.content ?? '', /Conferma colloquio/);

  // pageOnly read tools stay out of registry.list and MCP tools/list.
  const registry = (await app.inject('/trpc/registry.list')).json().result.data;
  assert.equal(
    registry.some((item: { path: string }) => item.path === 'mail.state' || item.path === 'study.today'),
    false,
  );
});

void test('agenda question combines calendar, study and notes and bounds oversized results', async (t) => {
  const bodies: ChatBody[] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        study: router({
          today: protectedProcedure
            .meta({
              label: 'Studio di oggi',
              description: 'Read today study blocks.',
              pageOnly: true,
              assistantRead: true,
            })
            .query(() => ({ today: '2026-12-03', detail: 'x'.repeat(5000) })),
        }),
      },
      fetch: async (_url, init) => {
        const body = parseBody(init);
        bodies.push(body);
        if (bodies.length === 1) {
          return llmReply(500, {
            content: '',
            tool_calls: [
              { function: { name: 'calendar_range', arguments: { from: '2026-12-03', to: '2026-12-03' } } },
              { function: { name: 'study_today', arguments: {} } },
              { function: { name: 'notes_open', arguments: {} } },
            ],
          });
        }
        return llmReply(1200, {
          content: 'Oggi hai Dentista alle 15:00, studio in programma e il post-it Ritira pacco.',
        });
      },
    },
  });
  t.after(() => app.close());

  await app.inject({
    method: 'POST',
    url: '/trpc/calendar.add',
    payload: { title: 'Dentista', day: '2026-12-03', start: '15:00', end: '16:00' },
  });
  await app.inject({
    method: 'POST',
    url: '/trpc/notes.add',
    payload: { text: 'Ritira pacco', forDay: '2026-12-03' },
  });

  const res = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'cosa ho oggi in agenda, di studio e nei post-it?' },
  });
  assert.equal(res.statusCode, 200, res.body);
  const data = res.json().result.data;
  assert.equal(data.text, 'Oggi hai Dentista alle 15:00, studio in programma e il post-it Ritira pacco.');
  assert.deepEqual(
    data.steps.map((step: { path: string }) => step.path),
    ['calendar.range', 'study.today', 'notes.open'],
  );
  const toolMessages = bodies[1]?.messages.filter((msg) => msg.role === 'tool') ?? [];
  assert.equal(toolMessages.length, 3);
  assert.match(toolMessages[0]?.content ?? '', /Dentista/);
  assert.equal(toolMessages[1]?.content.length, 4002);
  assert.match(toolMessages[2]?.content ?? '', /Ritira pacco/);
});

void test('only queries marked assistantRead are offered, and denied prefixes stay excluded', () => {
  const sample = router({
    publicRead: protectedProcedure
      .meta({ label: 'Lettura', description: 'Read fixture', pageOnly: true, assistantRead: true })
      .query(() => ({ ok: true })),
    labelledOnly: protectedProcedure
      .meta({ label: 'Solo etichetta', description: 'Labelled query not marked for assistant' })
      .query(() => ({ ok: true })),
    settings: router({
      secretRead: protectedProcedure
        .meta({ label: 'Impostazioni', description: 'Denied prefix read', pageOnly: true, assistantRead: true })
        .query(() => ({ ok: true })),
    }),
  });
  const paths = assistantActions(sample).map((action) => action.path);
  assert.deepEqual(paths, ['publicRead']);
});

void test('typed and voice turns follow the same path and return the same answer', async (t) => {
  const fake = createFakeVoice();
  fake.control.delay = 0;
  fake.control.text = 'che note ho?';
  let calls = 0;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: { enabled: true },
      voice: { enabled: true, input: 'fixture', modelDir: '/tmp/voice-fixture' },
    }),
    deps: {
      run: createFakeDesktop(),
      voice: fake.deps,
      fetch: async () => {
        calls++;
        if (calls % 2 === 1) {
          return llmReply(300, {
            content: '',
            tool_calls: [{ function: { name: 'notes_open', arguments: {} } }],
          });
        }
        return llmReply(380, { content: 'Hai un post-it aperto: comprare il latte.' });
      },
    },
  });
  t.after(() => app.close());

  await app.inject({ method: 'POST', url: '/trpc/notes.add', payload: { text: 'comprare il latte' } });

  const typed = (
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'che note ho?' } })
  ).json().result.data;
  const started = await app.inject({ method: 'POST', url: '/trpc/voice.start', payload: {} });
  assert.equal(started.statusCode, 200, started.body);
  let voiceState: { phase: string; answer: { text?: string; steps: { path: string; status: string }[] } | null } = {
    phase: 'idle',
    answer: null,
  };
  for (let attempt = 0; attempt < 500; attempt++) {
    await setImmediate();
    voiceState = (await app.inject({ method: 'GET', url: '/trpc/voice.state' })).json().result.data;
    if (voiceState.phase === 'idle' || voiceState.phase === 'error') break;
  }
  assert.equal(voiceState.phase, 'idle');
  assert.equal(voiceState.answer?.text, typed.text);
  assert.deepEqual(
    voiceState.answer?.steps.map(({ path, status }) => ({ path, status })),
    typed.steps.map(({ path, status }: { path: string; status: string }) => ({ path, status })),
  );

  const history = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(history.length, 2);
  assert.equal(history[0].source, 'voice');
  assert.equal(history[0].outcome, typed.text);
  assert.equal(history[1].source, 'text');
  assert.equal(history[1].outcome, typed.text);
});

void test('context guard fits default 16384 budget with read tools and refuses an over-budget second pass', async (t) => {
  const bodies: ChatBody[] = [];
  let secondPassEval = 600;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (_url, init) => {
        const body = parseBody(init);
        bodies.push(body);
        if (bodies.length % 2 === 1) {
          return llmReply(1000, {
            content: '',
            tool_calls: [{ function: { name: 'notes_open', arguments: {} } }],
          });
        }
        return llmReply(secondPassEval, { content: 'Nessun post-it aperto.' });
      },
    },
  });
  t.after(() => app.close());

  const ok = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'che note ho?' } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().result.data.text, 'Nessun post-it aperto.');
  // Conservative token bound (~3 chars per token): prompt + all offered tools stay well under 16384 - 512.
  const firstPayloadChars = JSON.stringify(bodies[0]).length;
  assert.ok(firstPayloadChars / 3 < 16384 - 512, `Prompt payload too large: ${firstPayloadChars} chars`);

  secondPassEval = 16384 - 100;
  const overflow = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'che note ho?' } });
  assert.equal(overflow.statusCode, 200);
  assert.equal(overflow.json().result.data.text, 'Troppe azioni per il modello: alza il contesto in Impostazioni');
});

void test('a typed reminder becomes a Post-it proposal and the note exists only after Aggiungi', async (t) => {
  const bodies: ChatBody[] = [];
  let scenario: 'today' | 'tomorrow' = 'today';
  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      onConfirmations: (value) => {
        confirmations = value;
      },
      run: createFakeDesktop(),
      fetch: async (_url, init) => {
        const body = parseBody(init);
        bodies.push(body);
        return llmReply(400, {
          content: '',
          tool_calls: [
            {
              function: {
                name: 'notes_add',
                arguments:
                  scenario === 'today'
                    ? { text: 'Comprare il latte' }
                    : { text: 'Chiamare il medico', forDay: '2026-12-04' },
              },
            },
          ],
        });
      },
    },
  });
  t.after(() => app.close());
  let pending: Array<{ id: string; input: unknown; proposal: boolean }> = [];
  assert.ok(confirmations);
  t.after(
    confirmations.subscribe((items) => {
      pending = items;
    }),
  );

  const res = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'ricordami di comprare il latte' },
  });
  assert.equal(res.statusCode, 200, res.body);
  const data = res.json().result.data;
  assert.equal(data.steps.length, 1);
  assert.equal(data.steps[0].path, 'notes.add');
  assert.equal(data.steps[0].status, 'awaiting confirmation');
  assert.match(data.text ?? '', /Non è ancora salvata/);
  assert.equal(pending[0]?.proposal, true);
  const before = (await app.inject({ method: 'GET', url: '/trpc/notes.open' })).json().result.data;
  assert.equal(before.length, 0);
  await confirmations.confirm(pending[0]?.id ?? '', { kind: 'loopback' });
  const notes = (await app.inject({ method: 'GET', url: '/trpc/notes.open' })).json().result.data;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].text, 'Comprare il latte');
  // System prompt mentions reminders -> notes_add, and notes_add description covers reminders.
  assert.match(bodies[0]?.messages[0]?.content ?? '', /notes_add/);

  scenario = 'tomorrow';
  const resTomorrow = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'ricordami domani di chiamare il medico' },
  });
  assert.equal(resTomorrow.statusCode, 200);
  assert.deepEqual(pending.at(-1)?.input, { text: 'Chiamare il medico', forDay: '2026-12-04' });
});

void test('riproduci UNETHICAL handles one match, two matches, zero matches and leaves browser media untouched', async (t) => {
  const desktop = createFakeDesktop();
  const playerctlCalls: string[][] = [];
  let mode: 'one' | 'two' | 'zero' = 'one';
  const played: string[] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: async (bin, args, options) => {
        if (bin === 'playerctl') playerctlCalls.push([bin, ...args]);
        return desktop(bin, args, options);
      },
      testRouters: {
        music: router({
          playByName: protectedProcedure
            .meta({
              label: 'Riproduci per nome',
              description: 'Search and play a track in Hub music player only.',
            })
            .input(z.object({ query: z.string().trim().min(1).max(200) }))
            .mutation(({ input }) => {
              if (mode === 'zero') return { status: 'none' as const, query: input.query, matches: [] };
              if (mode === 'one') {
                played.push('unethical01');
                return {
                  status: 'playing' as const,
                  song: { id: 'unethical01', title: 'UNETHICAL', artist: 'Faouzia' },
                };
              }
              return {
                status: 'multiple' as const,
                query: input.query,
                matches: [
                  { id: 'unethical01', title: 'UNETHICAL', artist: 'Faouzia' },
                  { id: 'unethical02', title: 'UNETHICAL (Acoustic)', artist: 'Faouzia' },
                ],
              };
            }),
        }),
      },
      fetch: async () =>
        llmReply(420, {
          content: '',
          tool_calls: [{ function: { name: 'music_playByName', arguments: { query: 'UNETHICAL' } } }],
        }),
    },
  });
  t.after(() => app.close());

  const one = (
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'riproduci UNETHICAL' } })
  ).json().result.data;
  assert.deepEqual(played, ['unethical01']);
  assert.match(one.text ?? '', /UNETHICAL/);
  assert.equal(one.clarification, undefined);

  mode = 'two';
  const two = (
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'riproduci UNETHICAL' } })
  ).json().result.data;
  assert.deepEqual(played, ['unethical01']);
  assert.match(two.clarification ?? '', /UNETHICAL/);
  assert.match(two.clarification ?? '', /UNETHICAL \(Acoustic\)/);

  mode = 'zero';
  const zero = (
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'riproduci UNETHICAL' } })
  ).json().result.data;
  assert.deepEqual(played, ['unethical01']);
  assert.match(zero.text ?? '', /Nessun brano trovato/);
  assert.equal(zero.clarification, undefined);

  assert.deepEqual(playerctlCalls, []);
});

void test('unmatched request returns plain refusal, records unsupported in history, and enforces the no-substitution prompt rule', async (t) => {
  let wrongCalls = 0;
  let sentSystem = '';
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        lavoro: router({
          pareriMancanti: loopbackProcedure
            .meta({ label: 'Pareri mancanti', description: 'Request missing job opinions in the background.' })
            .mutation(() => {
              wrongCalls++;
              return { started: true };
            }),
          mailCheck: router({
            run: loopbackProcedure
              .meta({ label: 'Controlla posta', description: 'Run background job mail analysis.' })
              .mutation(() => {
                wrongCalls++;
                return { started: true };
              }),
          }),
        }),
        study: router({
          setCurrent: protectedProcedure
            .meta({ label: 'Giorno corrente', description: 'Change the active current study day by key' })
            .input(z.object({ key: z.string() }))
            .mutation(() => {
              wrongCalls++;
            }),
        }),
      },
      fetch: async (_url, init) => {
        const body = parseBody(init);
        sentSystem = body.messages[0]?.content ?? '';
        return llmReply(420, { content: '', tool_calls: [] });
      },
    },
  });
  t.after(() => app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'prenota un tavolo per stasera' },
  });
  assert.equal(res.statusCode, 200, res.body);
  const data = res.json().result.data;
  assert.deepEqual(data.steps, []);
  assert.equal(data.text, 'Non so ancora farlo: prenota un tavolo per stasera');
  assert.equal(wrongCalls, 0);
  assert.match(sentSystem, /Non sostituire mai una richiesta con un'azione il cui scopo non corrisponde/);

  const history = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'unsupported');
  assert.equal(history[0].outcome, 'Non so ancora farlo: prenota un tavolo per stasera');
  assert.deepEqual(history[0].actions, []);
});

void test('music multiple returns five bounded trimmed options, plays chosen reply, returns none on one/zero matches, and stores no options in history', async (t) => {
  type Match = { id: string; title: string; artist: string };
  let mode: 'five' | 'oversized' | 'one' | 'zero' = 'five';
  const played: string[] = [];
  const fiveMatches: Match[] = [
    { id: 's1', title: 'Autobahn (2009 Remaster)', artist: 'Kraftwerk' },
    { id: 's2', title: 'Stigmates', artist: 'SCH' },
    { id: 's3', title: 'sorrido alla banca', artist: 'Vlonedelinquente' },
    { id: 's4', title: 'UNA MACCHINA', artist: 'Decesso' },
    { id: 's5', title: 'Solo Titolo', artist: '' },
  ];
  const oversizedMatches: Match[] = [
    { id: 'b0', title: '   ', artist: 'Ignored' },
    ...Array.from({ length: 7 }, (_, index) => ({
      id: `o${index}`,
      title: `  ${'T'.repeat(140)}-${index}  `,
      artist: `  ${'A'.repeat(100)}-${index}  `,
    })),
  ];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        music: router({
          playByName: protectedProcedure
            .meta({
              label: 'Riproduci per nome',
              description: 'Search and play a track in Hub music player only.',
            })
            .input(z.object({ query: z.string().trim().min(1).max(200) }))
            .mutation(({ input }) => {
              if (input.query === 'Autobahn (2009 Remaster) - Kraftwerk') {
                played.push('s1');
                return {
                  status: 'playing' as const,
                  song: { id: 's1', title: 'Autobahn (2009 Remaster)', artist: 'Kraftwerk' },
                };
              }
              if (mode === 'one') {
                played.push('s1');
                return {
                  status: 'playing' as const,
                  song: { id: 's1', title: 'Autobahn (2009 Remaster)', artist: 'Kraftwerk' },
                };
              }
              if (mode === 'zero') return { status: 'none' as const, query: input.query, matches: [] };
              return {
                status: 'multiple' as const,
                query: input.query,
                matches: mode === 'oversized' ? oversizedMatches : fiveMatches,
              };
            }),
        }),
      },
      fetch: async (_url, init) => {
        const body = parseBody(init);
        const last = body.messages.at(-1)?.content ?? '';
        const query = last === 'Autobahn (2009 Remaster) - Kraftwerk' ? last : "d'autobank";
        return llmReply(420, {
          content: '',
          tool_calls: [{ function: { name: 'music_playByName', arguments: { query } } }],
        });
      },
    },
  });
  t.after(() => app.close());

  const multiple = (
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: "metti su d'autobank" } })
  ).json().result.data;
  assert.match(multiple.clarification ?? '', /^Quale brano vuoi riprodurre\?/);
  assert.deepEqual(multiple.options, [
    { label: 'Autobahn (2009 Remaster)', detail: 'Kraftwerk', reply: 'Autobahn (2009 Remaster) - Kraftwerk' },
    { label: 'Stigmates', detail: 'SCH', reply: 'Stigmates - SCH' },
    { label: 'sorrido alla banca', detail: 'Vlonedelinquente', reply: 'sorrido alla banca - Vlonedelinquente' },
    { label: 'UNA MACCHINA', detail: 'Decesso', reply: 'UNA MACCHINA - Decesso' },
    { label: 'Solo Titolo', reply: 'Solo Titolo' },
  ]);

  const historyBefore = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(historyBefore.length, 1);
  assert.equal(historyBefore[0].status, 'clarification');
  assert.equal('options' in historyBefore[0], false);

  const chosen = (
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: {
        text: "metti su d'autobank",
        clarification: {
          question: multiple.clarification,
          reply: multiple.options[0].reply,
          historyId: multiple.historyId,
        },
      },
    })
  ).json().result.data;
  assert.deepEqual(played, ['s1']);
  assert.equal(chosen.text, 'Riproduco "Autobahn (2009 Remaster)" di Kraftwerk.');
  assert.equal(chosen.options, undefined);
  assert.equal(chosen.clarification, undefined);

  const historyAfter = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(historyAfter.length, 1);
  assert.equal(historyAfter[0].status, 'success');
  assert.equal(historyAfter[0].reply, 'Autobahn (2009 Remaster) - Kraftwerk');
  assert.equal('options' in historyAfter[0], false);

  mode = 'oversized';
  const capped = (
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'metti su qualcosa' } })
  ).json().result.data;
  assert.equal(capped.options?.length, 5);
  for (const option of capped.options ?? []) {
    assert.equal(option.label, option.label.trim());
    assert.ok(option.label.length > 0 && option.label.length <= 120);
    assert.equal(option.detail, option.detail?.trim());
    assert.ok((option.detail?.length ?? 0) <= 80);
    assert.equal(option.reply, option.reply.trim());
    assert.ok(option.reply.length > 0 && option.reply.length <= 300);
  }

  mode = 'one';
  const one = (
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'metti su autobahn' } })
  ).json().result.data;
  assert.equal(one.options, undefined);

  mode = 'zero';
  const zero = (
    await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'metti su inesistente' } })
  ).json().result.data;
  assert.equal(zero.options, undefined);
});

void test('followUp is stripped, validated, stored, and returned across local, read-tool, and cloud answers', async (t) => {
  let reply = 'Nessun colloquio previsto.\nSEGUITO: Sì, preparamele';
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (url) => {
        assert.equal(url, localUrl);
        return llmReply(100, {
          content: '',
          tool_calls: [{ function: { name: 'hub_answer', arguments: { text: reply } } }],
        });
      },
    },
  });
  t.after(() => app.close());

  const initialConv = (await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' })).json().result.data;
  const conversationId = initialConv.conversationId;

  const validRes = (
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'come funziona il seguito?', conversationId },
    })
  ).json().result.data;
  assert.equal(validRes.text, 'Nessun colloquio previsto.');
  assert.equal(validRes.followUp, 'Sì, preparamele');

  const conv = (await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' })).json().result.data;
  assert.equal(conv.turns[0].outcome, 'Nessun colloquio previsto.');
  assert.equal(conv.turns[0].followUp, 'Sì, preparamele');

  const history = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(history[0].outcome, 'Nessun colloquio previsto.');
  assert.equal(history[0].followUp, 'Sì, preparamele');

  reply = 'Risposta normale senza seguito.';
  const plainRes = (
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'altra domanda?', conversationId },
    })
  ).json().result.data;
  assert.equal(plainRes.text, 'Risposta normale senza seguito.');
  assert.equal(plainRes.followUp, undefined);

  reply = 'Risposta con markup.\nSEGUITO: **Prepara** tutto';
  const markupRes = (
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'con markup?', conversationId },
    })
  ).json().result.data;
  assert.equal(markupRes.text, 'Risposta con markup.');
  assert.equal(markupRes.followUp, undefined);

  reply = 'Risposta con link.\nSEGUITO: Apri https://example.com adesso';
  const urlRes = (
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'con url?', conversationId },
    })
  ).json().result.data;
  assert.equal(urlRes.text, 'Risposta con link.');
  assert.equal(urlRes.followUp, undefined);

  reply = `Risposta lunga.\nSEGUITO: ${'a'.repeat(61)}`;
  const longRes = (
    await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'troppo lungo?', conversationId },
    })
  ).json().result.data;
  assert.equal(longRes.text, 'Risposta lunga.');
  assert.equal(longRes.followUp, undefined);

  const updatedHistory = (await app.inject({ method: 'GET', url: '/trpc/assistant.history' })).json().result.data;
  assert.equal(updatedHistory[0].followUp, null);
  assert.equal(updatedHistory[1].followUp, null);
  assert.equal(updatedHistory[2].followUp, null);
  assert.equal(updatedHistory[3].followUp, null);
  assert.equal(updatedHistory[4].followUp, 'Sì, preparamele');
});

void test('followUp works on local read-tool second pass and cloud preferred answers', async (t) => {
  let localCalls = 0;
  const localApp = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (url) => {
        assert.equal(url, localUrl);
        localCalls++;
        if (localCalls === 1) {
          return llmReply(100, {
            content: '',
            tool_calls: [{ function: { name: 'calendar_range', arguments: { from: '2026-12-14', to: '2026-12-14' } } }],
          });
        }
        return llmReply(100, {
          content: 'Nessun evento in agenda oggi.\nSEGUITO: Aggiungilo al calendario',
          tool_calls: [],
        });
      },
    },
  });
  t.after(() => localApp.close());

  const readRes = (
    await localApp.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'che eventi ho in agenda?' } })
  ).json().result.data;
  assert.equal(readRes.text, 'Nessun evento in agenda oggi.');
  assert.equal(readRes.followUp, 'Aggiungilo al calendario');

  const cloudUrl = 'https://cloud.test/openai/v1';
  const cloudApp = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: {
        enabled: true,
        cloud: {
          url: cloudUrl,
          apiKey: 'sk-test-never-logged',
          model: 'cloud-model',
          mode: 'preferred',
          perMinute: 30,
        },
      },
    }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith(cloudUrl)) {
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
                        arguments: JSON.stringify({ text: 'Risposta dal cloud.\nSEGUITO: Sì, preparamele' }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        throw peerOffline();
      },
    },
  });
  t.after(() => cloudApp.close());

  const cloudConvId = (await cloudApp.inject({ method: 'GET', url: '/trpc/assistant.conversation' })).json().result.data
    .conversationId;
  const cloudRes = (
    await cloudApp.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'domanda generica?', conversationId: cloudConvId },
    })
  ).json().result.data;
  assert.equal(cloudRes.cloud, true);
  assert.equal(cloudRes.text, 'Risposta dal cloud.');
  assert.equal(cloudRes.followUp, 'Sì, preparamele');

  const cloudConv = (await cloudApp.inject({ method: 'GET', url: '/trpc/assistant.conversation' })).json().result.data;
  assert.equal(cloudConv.turns[0].outcome, 'Risposta dal cloud.');
  assert.equal(cloudConv.turns[0].followUp, 'Sì, preparamele');
});

void test('an answer read from search.records keeps the rows it used on the turn', async (t) => {
  let reply = '';
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (_url, init) =>
        parseBody(init).messages.some((message) => message.role === 'tool')
          ? llmReply(500, { content: reply })
          : llmReply(400, {
              content: '',
              tool_calls: [{ function: { name: 'search_records', arguments: { query: 'dentista' } } }],
            }),
    },
  });
  t.after(() => app.close());
  const added = await app.inject({
    method: 'POST',
    url: '/trpc/calendar.add',
    payload: { title: 'Dentista Ferri', day: '2026-11-08' },
  });
  assert.equal(added.statusCode, 200, added.body);

  const turns = async () => {
    const res = await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' });
    return res.json().result.data;
  };
  const ask = async (text: string) => {
    reply = text;
    const res = await app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'quando ho il dentista?', conversationId: (await turns()).conversationId },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().result.data.sources, undefined);
    return (await turns()).turns.at(-1);
  };

  const found = await ask("Il dentista Ferri è l'8 novembre.");
  assert.deepEqual(found.sources, [
    { module: 'calendar', title: 'Dentista Ferri', day: '2026-11-08', href: '/desk/calendar?day=2026-11-08' },
  ]);
  const unrelated = await ask('Non ho trovato nulla.');
  assert.deepEqual(unrelated.sources, []);
});

void test('A3: a blocked claim, an unchecked answer and a turn that acted offer no follow-up', async (t) => {
  let message: Parameters<typeof llmReply>[1] = { content: '' };
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: { run: createFakeDesktop(), fetch: async () => llmReply(100, message) },
  });
  t.after(() => app.close());
  const ask = async (text: string) =>
    (await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text } })).json().result.data;
  const seguito = '\nSEGUITO: E domani?\nSEGUITO: E venerdì?';

  message = {
    content: '',
    tool_calls: [{ function: { name: 'hub_answer', arguments: { text: `Ho aggiunto l'evento.${seguito}` } } }],
  };
  const claim = await ask('come va?');
  assert.equal(claim.followUp, undefined);
  assert.doesNotMatch(claim.text, /SEGUITO/);

  message = { content: `Domani non hai nulla.${seguito}` };
  const unchecked = await ask('che impegni ho in calendario?');
  assert.equal(unchecked.followUp, undefined);

  message = {
    content: `Fatto.${seguito}`,
    tool_calls: [
      { function: { name: 'calendar_range', arguments: { from: '2026-12-14', to: '2026-12-14' } } },
      { function: { name: 'audio_setVolume', arguments: { value: 0.3 } } },
    ],
  };
  const acted = await ask('abbassa il volume audio e controlla il calendario');
  assert.equal(acted.steps.length, 2, JSON.stringify(acted));
  assert.equal(acted.followUp, undefined);
});
