import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { openDb } from '../../db/index.ts';
import { briefState } from '../../db/schema.ts';
import { createNotes } from '../notes/notes.ts';
import { collectNoteItems, createBrief } from './brief.ts';
import { createCapabilityRegistry, type CapabilityRegistry } from '../../core/capabilities.ts';
import { configSchema } from '../../core/config.ts';
import { testLlm } from '../../testing/llm.ts';

process.env.NODE_ENV = 'test';
const config = configSchema.parse({ assistant: { enabled: true } });
const at = new Date(2026, 0, 5, 8);
const requestSchema = z.object({ messages: z.array(z.object({ content: z.string() })) });
const sentSchema = z.object({ day: z.string(), items: z.array(z.object({ source: z.string(), text: z.string() })) });
const reply = () => Response.json({ choices: [{ message: { content: JSON.stringify({ bullets: ['ok'] }) } }] });

type Source = { items: (day: string) => { text: string; time: string | null }[]; reads?: readonly string[] };

/** Runs one Brief for 2026-01-05 with one Post-it and returns what the model was sent. */
async function briefFor(setup: (registry: CapabilityRegistry) => void, isClosed?: (module: string) => boolean) {
  const db = openDb(':memory:');
  await createNotes(db, () => at).add({ text: 'Post-it', forDay: '2026-01-05' }, 'desk');
  const registry = createCapabilityRegistry();
  setup(registry);
  let sent: z.infer<typeof sentSchema> | undefined;
  let system = '';
  const fetcher: typeof fetch = async (_url, init) => {
    const body = requestSchema.parse(JSON.parse(typeof init?.body === 'string' ? init.body : ''));
    system = body.messages[0]?.content ?? '';
    sent = sentSchema.parse(JSON.parse(body.messages.at(-1)?.content ?? ''));
    return reply();
  };
  const warns: unknown[][] = [];
  const brief = createBrief({
    db,
    config: config.assistant,
    llm: testLlm(fetcher),
    log: { warn: (...args: unknown[]) => void warns.push(args) },
    now: () => at,
    capabilities: registry,
    isClosed,
  });
  const state = await brief.ensureToday();
  const row = db.select().from(briefState).get();
  db.$client.close();
  return { sent, system, state, warns, itemsJson: row?.itemsJson ?? '' };
}

void test('sources are appended after the Post-its, timed ones first, each with its own source name', async () => {
  const days: string[] = [];
  const { sent } = await briefFor((registry) => {
    registry.register('brief:weather', {
      items: (day: string) => {
        days.push(day);
        return [{ text: 'Sereno, 8 gradi', time: null }];
      },
    } satisfies Source);
    registry.register('brief:study', {
      items: () => [
        { text: 'Ripasso di chimica', time: '15:00' },
        { text: 'Scadenza esame', time: null },
        { text: 'Lezione di fisica', time: '09:30' },
      ],
    } satisfies Source);
  });
  assert.deepEqual(days, ['2026-01-05']);
  assert.deepEqual(sent?.items, [
    { source: 'notes', text: 'Post-it' },
    { source: 'brief:study', text: '09:30 Lezione di fisica' },
    { source: 'brief:study', text: '15:00 Ripasso di chimica' },
    { source: 'brief:weather', text: 'Sereno, 8 gradi' },
    { source: 'brief:study', text: 'Scadenza esame' },
  ]);
});

void test('a source is cut to 5 items and 200 characters, and counts report each source', async () => {
  const { sent, state } = await briefFor((registry) => {
    registry.register('brief:study', {
      items: () => [
        { text: 'x'.repeat(300), time: null },
        ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((text) => ({ text, time: null })),
      ],
    } satisfies Source);
  });
  const study = sent?.items.filter((item) => item.source === 'brief:study') ?? [];
  assert.equal(study.length, 5);
  assert.equal(study[0]?.text.length, 200);
  assert.deepEqual(state.counts, { calendar: 0, notes: 1, 'brief:study': 5 });
});

void test('a source that throws is skipped with a payload-free warning and the others stay', async () => {
  const { sent, warns } = await briefFor((registry) => {
    registry.register('brief:bad', {
      items: () => {
        throw new Error('secret detail that must not be logged');
      },
    } satisfies Source);
    registry.register('brief:weather', { items: () => [{ text: 'Pioggia', time: null }] } satisfies Source);
  });
  assert.deepEqual(
    sent?.items.map((item) => item.text),
    ['Post-it', 'Pioggia'],
  );
  assert.deepEqual(warns, [[{ reason: 'source', source: 'brief:bad' }, 'Brief source failed']]);
});

void test('without sources the items and counts are what they were', async () => {
  const { sent, state } = await briefFor(() => {});
  assert.deepEqual(sent?.items, [{ source: 'notes', text: 'Post-it' }]);
  assert.deepEqual(state.counts, { calendar: 0, notes: 1 });
});

void test('source items are stored with the prepared items, so a change moves the fingerprint', async () => {
  const { itemsJson } = await briefFor((registry) => {
    registry.register('brief:weather', { items: () => [{ text: 'Neve', time: null }] } satisfies Source);
  });
  assert.match(itemsJson, /"source":"brief:weather"/);
  assert.match(itemsJson, /Neve/);
});

void test('the prompt tells the model that planned items are plans, never things already done', async () => {
  const { system } = await briefFor(() => undefined);
  assert.match(system, /pianificat/i);
  assert.match(system, /non .*(già|gia).*(fatt|svolt)/i);
});

void test('a note left for Claude stays out of the Brief', async () => {
  const db = openDb(':memory:');
  const notes = createNotes(db, () => at);
  await notes.add({ text: 'Compra il latte', forDay: '2026-01-05' }, 'desk');
  await notes.add({ text: 'Controlla la CI', forDay: '2026-01-05', forClaude: true }, 'agent:test');
  assert.deepEqual(
    collectNoteItems(db, { forDay: '2026-01-05', forOwner: true }).map((note) => note.text),
    ['Compra il latte'],
  );
  assert.equal(collectNoteItems(db, { forDay: '2026-01-05' }).length, 2);
  db.$client.close();
});

void test('closing Posta keeps the requests found in the mail from the model, and still lists them', async () => {
  const { sent, state } = await briefFor(
    (registry) => {
      registry.register('brief:lavoro', {
        items: () => [{ text: 'Da fare: Manda il modulo (Ottone)', time: null }],
      } satisfies Source);
    },
    (target) => target.startsWith('lavoro.mailCheck'),
  );
  assert.deepEqual(sent?.items, [{ source: 'notes', text: 'Post-it' }]);
  assert.match(JSON.stringify(state), /Manda il modulo/);
});

void test('a source declaring reads is kept out of the model when any declared module or itself is closed', async () => {
  const register = (registry: CapabilityRegistry) => {
    registry.register('brief:meetings', {
      reads: ['garden'],
      items: () => [{ text: 'Orazio: il libro sul balcone', time: null }],
    } satisfies Source);
  };

  // Neither closed: item reaches the model.
  const open = await briefFor(register, () => false);
  assert.deepEqual(open.sent?.items, [
    { source: 'notes', text: 'Post-it' },
    { source: 'brief:meetings', text: 'Orazio: il libro sul balcone' },
  ]);

  // Only the declared dependency (`garden`) closed: excluded from model, kept verbatim in state.
  const depClosed = await briefFor(register, (mod) => mod === 'garden');
  assert.deepEqual(depClosed.sent?.items, [{ source: 'notes', text: 'Post-it' }]);
  assert.match(JSON.stringify(depClosed.state), /Orazio: il libro sul balcone/);

  // Only the source's own module (`meetings`) closed: excluded from model, kept verbatim in state.
  const selfClosed = await briefFor(register, (mod) => mod === 'meetings');
  assert.deepEqual(selfClosed.sent?.items, [{ source: 'notes', text: 'Post-it' }]);
  assert.match(JSON.stringify(selfClosed.state), /Orazio: il libro sul balcone/);
});
