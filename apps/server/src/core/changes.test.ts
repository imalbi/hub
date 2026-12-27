import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { createCalendar, createCalendarCapability } from '../modules/calendar/calendar.ts';
import { openDb } from '../db/index.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { buildServer } from '../server.ts';
import { emptyConfig } from './config.ts';
import { onDataChange } from './data-changes.ts';

process.env.NODE_ENV = 'test';

// Only a request that says so is the PC, so a socket from 127.0.0.1 can also act as a phone.
const app = buildServer({
  dbPath: ':memory:',
  deps: { run: createFakeDesktop() },
  config: emptyConfig,
  isLoopback: ({ headers }) => headers['x-test-pc'] === '1',
});
let port = 0;
before(async () => {
  port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
});
after(() => app.close());

const answer = z.object({ result: z.object({ data: z.unknown() }) });
async function mutate(path: string, input: object, headers: Record<string, string> = { 'x-test-pc': '1' }) {
  const response = await app.inject({
    method: 'POST',
    url: `/trpc/${path}`,
    headers: { 'content-type': 'application/json', ...headers },
    payload: JSON.stringify(input),
  });
  assert.equal(response.statusCode, 200, response.body);
  return answer.parse(response.json()).result.data;
}

async function pair(scope: 'deck' | 'guest') {
  const { code } = z.object({ code: z.string() }).parse(await mutate('pairing.createCode', { scope }));
  return z.object({ token: z.string() }).parse(await mutate('pairing.redeem', { code, deviceName: 'Prova' }, {})).token;
}

const message = z.object({
  result: z.object({ data: z.array(z.string()).optional() }).optional(),
  error: z.object({ data: z.object({ code: z.string() }) }).optional(),
});

/** The PC (no token) or a paired phone listening to `changes.onData`. */
async function listen(t: TestContext, token?: string, pc = token === undefined) {
  const heard: string[][] = [];
  const errors: string[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc?connectionParams=1`, {
    headers: { Origin: 'http://127.0.0.1:5173', ...(pc && { 'x-test-pc': '1' }) },
  });
  t.after(() => ws.close());
  ws.addEventListener('message', (event) => {
    const { result, error } = message.parse(JSON.parse(String(event.data)));
    if (result?.data) heard.push(result.data);
    if (error) errors.push(error.data.code);
  });
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ method: 'connectionParams', data: token ? { token } : null }));
    ws.send(
      JSON.stringify({ id: 1, method: 'subscription', params: { path: 'changes.onData', input: { page: 'here' } } }),
    );
  });
  for (let waited = 0; !heard.length && !errors.length && waited < 2000; waited += 20) await sleep(20);
  return { heard, errors };
}

const addEvent = (title: string, headers?: Record<string, string>) =>
  mutate('calendar.add', { title, day: '2031-03-04', kind: 'event' }, headers);

void test('a burst of changes reaches a page as one message with each module once', async (t) => {
  const pc = await listen(t);
  assert.deepEqual(pc.heard, [[]]);
  await addEvent('Prova coro');
  await addEvent('Ritiro pacco');
  await mutate('notes.add', { text: 'Comprare viti' });
  await sleep(600);
  assert.deepEqual(pc.heard, [[], ['calendar', 'notes']]);
});

void test('a page does not hear its own change, another one does', async (t) => {
  const pc = await listen(t);
  await addEvent('Dal mio tavolo', { 'x-test-pc': '1', 'x-hub-page': 'here' });
  await sleep(600);
  assert.deepEqual(pc.heard, [[]]);
  await addEvent("Dall'altra pagina", { 'x-test-pc': '1', 'x-hub-page': 'there' });
  await sleep(600);
  assert.deepEqual(pc.heard, [[], ['calendar']]);
});

void test('a phone hears only what it may read, a guest and a stranger hear nothing', async (t) => {
  // Paired first: pairing is itself a change, and would be announced to whoever is already listening.
  const [deckToken, guestToken] = [await pair('deck'), await pair('guest')];
  await sleep(100);
  const owner = await listen(t);
  const deck = await listen(t, deckToken);
  const guest = await listen(t, guestToken);
  const stranger = await listen(t, undefined, false);
  // Connected agents are the owner's alone: a phone is never told they changed.
  await mutate('agents.create', { name: 'Prova' });
  await addEvent('Cena al circolo');
  await sleep(600);
  assert.deepEqual(deck.heard, [[], ['calendar']]);
  assert.deepEqual(owner.heard, [[], ['agents', 'calendar']]);
  assert.deepEqual([guest.heard, guest.errors], [[], ['FORBIDDEN']]);
  assert.deepEqual([stranger.heard, stranger.errors], [[], ['UNAUTHORIZED']]);
});

void test('an event another module writes is announced as the calendar, only when something changed', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const heard: string[] = [];
  onDataChange(db, (path) => heard.push(path));
  const linked = createCalendarCapability(db, createCalendar(db));
  const event = { title: 'Colloquio di prova', day: '2031-03-04', start: '10:00', end: null };
  linked.upsertLinked('lavoro:1', event);
  linked.upsertLinked('lavoro:1', event);
  linked.removeLinked('lavoro:1');
  linked.removeLinked('lavoro:1');
  assert.deepEqual(heard, ['calendar.linked', 'calendar.linked']);
});
