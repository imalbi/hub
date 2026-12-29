import assert from 'node:assert/strict';
import { TRPCError } from '@trpc/server';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Context } from '../../core/trpc.ts';
import { setImmediate } from 'node:timers/promises';
import { openDb } from '../../db/index.ts';
import { briefState } from '../../db/schema.ts';
import { createCalendar } from './calendar.ts';
import { createNotes } from '../notes/notes.ts';
import { buildServer } from '../../server.ts';
import { createFakeDesktop } from '../../testing/fake-desktop.ts';
import { createDeviceSockets } from '../../core/auth.ts';
import { createFiles } from '../../core/files.ts';
import { createJobRunner } from '../../core/jobs.ts';
import { streamSpawn } from '../../core/exec.ts';
import { createBrief, createBriefRouter } from './brief.ts';
import { checkRemotePolicy, DEFAULT_REMOTE_POLICY } from '../../core/remote-policy.ts';
import { router } from '../../core/trpc.ts';
import { configSchema } from '../../core/config.ts';
import { createInbox, scopeInboxWriter } from '../../core/inbox.ts';
import { notifyDataChange } from '../../core/data-changes.ts';
import { createCapabilityRegistry } from '../../core/capabilities.ts';
import { createLlmGate } from '../../core/llm-gate.ts';
import { peerOffline } from '../../core/errors.ts';
import { testLlm } from '../../testing/llm.ts';
import type { CoreConfig } from '../../core/config-schema.ts';

process.env.NODE_ENV = 'test';
const bullets = ['Un appuntamento in calendario.', 'Un post-it per oggi.', 'Il resto della giornata è libero.'];
const response = () => Response.json({ choices: [{ message: { content: JSON.stringify({ bullets }) } }] });
// The ia service shares the Brief's logger and warns once per failed call; these tests count the Brief's own warning.
function briefWarnings(warnings: unknown[]) {
  return warnings.filter((entry) => Array.isArray(entry) && entry[1] === 'Brief unavailable');
}

const config = configSchema.parse({ assistant: { enabled: true } });
const quiet = { warn() {} };
const at = new Date(2026, 0, 5, 8);

void test('brief coalesces tabs, persists across DB restart, refreshes explicitly and rolls over locally', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'hub-brief-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'hub.db');
  let db = openDb(path);
  t.after(() => db.$client.close());
  const notes = createNotes(db, () => at);
  await notes.add({ text: 'Giorno 1', forDay: '2026-01-05' }, 'desk');
  await notes.add({ text: 'Giorno 2', forDay: '2026-01-06' }, 'desk');
  let calls = 0;
  let clock = at;
  const fetcher: typeof fetch = async () => {
    calls++;
    return response();
  };
  let brief = createBrief({ db, config: config.assistant, llm: testLlm(fetcher), log: quiet, now: () => clock });
  const results = await Promise.all([brief.ensureToday(), brief.ensureToday()]);
  assert.equal(calls, 1);
  assert.deepEqual(results[0]?.bullets, bullets);
  assert.equal(results[0]?.lastCursorAt, at.getTime());
  db.$client.close();
  db = openDb(path);
  brief = createBrief({ db, config: config.assistant, llm: testLlm(fetcher), log: quiet, now: () => clock });
  await brief.ensureToday();
  assert.equal(calls, 1);
  clock = new Date(2026, 0, 5, 9);
  assert.equal((await brief.refresh()).generatedAt, clock.getTime());
  assert.equal(calls, 2);
  clock = new Date(2026, 0, 6, 0, 1);
  assert.equal((await brief.ensureToday()).day, '2026-01-06');
  assert.equal(calls, 3);
});

void test('bounded context includes live notes, events and series occurrences with skips', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const calendar = createCalendar(db, () => at);
  calendar.add({ title: 'Appuntamento', day: '2026-01-05', start: '09:00' }, 'desk');
  calendar.add({ title: 'Domani', day: '2026-01-06' }, 'desk');
  const removed = calendar.add({ title: 'Rimosso', day: '2026-01-05' }, 'desk');
  calendar.setRemoved(removed.id, true);
  calendar.addSeries(
    {
      title: 'Serie',
      kind: 'event',
      person: null,
      days: [{ weekday: 1, start: '11:00', end: '12:00' }],
      fromDay: '2026-01-01',
      untilDay: null,
    },
    'desk',
  );
  const skipped = calendar.addSeries(
    {
      title: 'Salto',
      kind: 'event',
      person: null,
      days: [{ weekday: 1, start: '13:00', end: '14:00' }],
      fromDay: '2026-01-01',
      untilDay: null,
    },
    'desk',
  );
  calendar.editOccurrence(skipped.id, '2026-01-05', null);
  const notes = createNotes(db, () => at);
  await notes.add({ text: 'Post-it', forDay: '2026-01-05' }, 'desk');
  await notes.add({ text: 'Domani', forDay: '2026-01-06' }, 'desk');
  const removedNote = await notes.add({ text: 'Rimosso', forDay: '2026-01-05' }, 'desk');
  await notes.setRemoved(removedNote.id, true);
  let request = '';
  const brief = createBrief({
    db,
    config: config.assistant,
    log: quiet,
    now: () => at,
    llm: testLlm(async (_url, init) => {
      request = typeof init?.body === 'string' ? init.body : '';
      return response();
    }),
  });
  const result = await brief.ensureToday();
  assert.deepEqual(result.counts, { calendar: 2, notes: 1 });
  for (const title of ['Appuntamento', 'Serie', 'Post-it']) assert.ok(request.includes(title));
  for (const title of ['Domani', 'Rimosso', 'Salto']) assert.equal(request.includes(title), false);
  for (let index = 0; index < 30; index++) await notes.add({ text: 'x'.repeat(800), forDay: '2026-01-05' }, 'desk');
  assert.equal((await brief.refresh()).counts.notes, 20);
  assert.equal(request.includes('x'.repeat(401)), false);
});

void test('the brief reads only the owner calendar, not a relative shift or event', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const calendar = createCalendar(db, () => at);
  calendar.add({ title: 'Appuntamento', day: '2026-01-05', start: '09:00' }, 'desk');
  calendar.add(
    { title: 'Turno', day: '2026-01-05', start: '08:00', end: '16:00', kind: 'shift', person: 'Elsa' },
    'desk',
  );
  calendar.add({ title: 'Cena da Anna', day: '2026-01-05', start: '20:00', person: 'Anna' }, 'desk');
  let request = '';
  const brief = createBrief({
    db,
    config: config.assistant,
    log: quiet,
    now: () => at,
    llm: testLlm(async (_url, init) => {
      request = typeof init?.body === 'string' ? init.body : '';
      return response();
    }),
  });
  const result = await brief.ensureToday();
  assert.equal(result.counts.calendar, 1);
  assert.ok(request.includes('Appuntamento'));
  for (const title of ['Turno', 'Cena da Anna', 'Elsa']) assert.equal(request.includes(title), false);
});

void test('background chat yields to interactive calls', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  await createNotes(db, () => at).add({ text: 'Post-it', forDay: '2026-01-05' }, 'desk');
  const gate = createLlmGate();
  const order: string[] = [];
  let release: (() => void) | undefined;
  const active = gate(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const brief = createBrief({
    db,
    config: config.assistant,
    now: () => at,
    log: quiet,
    llm: testLlm(
      async () => {
        order.push('chat');
        return response();
      },
      { gate },
    ),
  });
  const background = brief.ensureToday();
  const interactive = gate(
    async () => {
      order.push('assistant');
    },
    { front: true },
  );
  release?.();
  await Promise.all([active, background, interactive]);
  assert.deepEqual(order, ['assistant', 'chat']);
});

for (const failure of ['disabled', 'network', '500', 'invalid', 'timeout']) {
  void test(`brief degrades on ${failure}, preserves cursor and never retries automatically`, async (t) => {
    if (failure === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const db = openDb(':memory:');
    t.after(() => db.$client.close());
    await createNotes(db, () => at).add({ text: 'Post-it', forDay: '2026-01-05' }, 'desk');
    db.insert(briefState)
      .values({ id: 1, day: '2026-01-04', status: 'ready', lastCursorAt: new Date(123), itemsJson: '[]' })
      .run();
    const warnings: unknown[] = [];
    let calls = 0;
    const log = {
      warn: (...args: unknown[]) => {
        warnings.push(args);
      },
    };
    const args = {
      db,
      config: { ...config.assistant, enabled: failure !== 'disabled' },
      now: () => at,
      log,
      llm: testLlm(
        async () => {
          calls++;
          if (failure === 'network') throw new Error('private provider payload');
          if (failure === '500') return new Response('private provider payload', { status: 500 });
          if (failure === 'timeout') return new Promise<Response>(() => {});
          return Response.json({ choices: [{ message: { content: 'invalid' } }] });
        },
        { log },
      ),
    };
    let brief = createBrief(args);
    const work = brief.ensureToday();
    if (failure === 'timeout') t.mock.timers.tick(30_000);
    const result = await work;
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.counts, { calendar: 0, notes: 1 });
    assert.equal(result.lastCursorAt, 123);
    assert.equal(result.generatedAt, null);
    brief = createBrief(args);
    await brief.ensureToday();
    assert.equal(calls, failure === 'disabled' ? 0 : 1);
    assert.equal(briefWarnings(warnings).length, 1);
    assert.equal(JSON.stringify(warnings).includes('private provider payload'), false);
  });
}

void test('brief routes protect context and register only refresh, also after a server restart', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'hub-brief-server-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'hub.db');
  const gate = createLlmGate();
  const make = () =>
    buildServer({ dbPath: path, deps: { run: createFakeDesktop(), fetch: async () => response(), llmGate: gate } });
  let app = make();
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/trpc/calendar.brief.ensureToday',
        headers: { 'content-type': 'application/json' },
        payload: 'null',
      })
    ).statusCode,
    200,
  );
  const actions = (await app.inject('/trpc/registry.list')).json().result.data;
  assert.ok(actions.some((a: { path: string }) => a.path === 'calendar.brief.refresh'));
  assert.ok(!actions.some((a: { path: string }) => a.path === 'calendar.brief.ensureToday'));
  await app.close();
  app = make();
  t.after(() => app.close());
  const remote = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() }, isLoopback: () => false });
  t.after(() => remote.close());
  for (const route of ['latest', 'ensureToday', 'refresh']) {
    const result = await remote.inject({
      method: route === 'latest' ? 'GET' : 'POST',
      url: `/trpc/calendar.brief.${route}`,
      ...(route !== 'latest' && { headers: { 'content-type': 'application/json' }, payload: 'null' }),
    });
    assert.equal(result.statusCode, 401);
  }
});

void test('cached context is available to agents, never paired devices; only loopback can generate', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const brief = createBrief({ db, config: config.assistant, llm: testLlm(async () => response()), log: quiet });
  const routes = createBriefRouter(brief);
  const context = {
    db,
    files,
    jobs,
    config,
    run: createFakeDesktop(),
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  };
  const agent = routes.createCaller({ ...context, client: { kind: 'agent', agentId: 1, name: 'Test' } });
  const device = routes.createCaller({
    ...context,
    client: { kind: 'device', deviceId: 1, expiresAt: Date.now() + 86_400_000, scope: 'deck' },
  });
  assert.equal((await agent.latest()).status, 'idle');
  await assert.rejects(device.latest(), { code: 'FORBIDDEN' });
  for (const caller of [agent, device]) {
    await assert.rejects(caller.ensureToday(), { code: 'FORBIDDEN' });
    await assert.rejects(caller.refresh(), { code: 'FORBIDDEN' });
  }
  assert.equal(brief.latest().day, null);
});

void test('brief propagates Peer node offline PRECONDITION_FAILED on ensureToday and refresh', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  await createNotes(db, () => at).add({ text: 'Post-it', forDay: '2026-01-05' }, 'desk');
  const warnings: unknown[] = [];
  const log = {
    warn: (...args: unknown[]) => {
      warnings.push(args);
    },
  };
  const brief = createBrief({
    db,
    config: config.assistant,
    now: () => at,
    log,
    llm: testLlm(
      async () => {
        throw peerOffline();
      },
      { log },
    ),
  });

  await assert.rejects(
    () => brief.ensureToday(),
    (error) =>
      error instanceof TRPCError && error.code === 'PRECONDITION_FAILED' && error.message === 'Peer node offline',
  );
  await assert.rejects(
    () => brief.refresh(),
    (error) =>
      error instanceof TRPCError && error.code === 'PRECONDITION_FAILED' && error.message === 'Peer node offline',
  );
  assert.deepEqual(briefWarnings(warnings), [
    [{ reason: 'peer_offline' }, 'Brief unavailable'],
    [{ reason: 'peer_offline' }, 'Brief unavailable'],
  ]);
  assert.equal(brief.latest().status, 'unavailable');
});

void test('B1: new daily brief writes one inbox row and same-day refresh writes none', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let clock = new Date(2026, 0, 5, 8);
  const notes = createNotes(db, () => clock);
  await notes.add({ text: 'Giorno 1', forDay: '2026-01-05' }, 'desk');
  await notes.add({ text: 'Giorno 2', forDay: '2026-01-06' }, 'desk');
  const inbox = createInbox({ db, now: () => clock.getTime() });
  const brief = createBrief({
    db,
    config: config.assistant,
    now: () => clock,
    log: quiet,
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    llm: testLlm(async () =>
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                bullets: ['A'.repeat(280), 'B'.repeat(280), 'C'.repeat(280)],
              }),
            },
          },
        ],
      }),
    ),
  });

  await brief.ensureToday();
  const afterEnsure = inbox.list();
  assert.equal(afterEnsure.length, 1);
  const first = afterEnsure[0];
  assert.ok(first);
  assert.equal(first.writer, 'calendar');
  assert.equal(first.link, '/desk');
  assert.ok(first.summary.length <= 600);
  assert.ok(first.summary.endsWith('…'));

  clock = new Date(2026, 0, 5, 11);
  await brief.refresh();
  assert.equal(inbox.list().length, 1);

  clock = new Date(2026, 0, 6, 8);
  await brief.ensureToday();
  assert.equal(inbox.list().length, 2);
});

function prepared() {
  const db = openDb(':memory:');
  let clock = new Date(2026, 0, 5, 15);
  let online = true;
  let calls = 0;
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const inbox = createInbox({ db, now: () => clock.getTime() });
  const brief = createBrief({
    db,
    config: config.assistant,
    now: () => clock,
    log: quiet,
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    schedule: (fn, ms) => {
      const timer = { fn, ms, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    llm: testLlm(async () => {
      if (!online) throw new Error('offline');
      calls++;
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ bullets: [`Preparato ${calls}`] }) } }],
      });
    }),
  });
  brief.start();
  const quietTimers = () => timers.filter((timer) => timer.live && timer.ms === 10 * 60_000);
  const settle = async () => {
    for (let i = 0; i < 20; i++) await setImmediate();
  };
  return {
    db,
    brief,
    inbox,
    quietTimers,
    settle,
    calls: () => calls,
    setClock: (value: Date) => (clock = value),
    setOnline: (value: boolean) => (online = value),
    notes: createNotes(db, () => clock),
    change: async () => {
      notifyDataChange(db, 'notes.add');
      for (const timer of quietTimers()) {
        timer.live = false;
        timer.fn();
      }
      await settle();
    },
  };
}

void test('A1: prepared at 15:00 on unchanged data, model off at delivery: the stored text is sent', async (t) => {
  const f = prepared();
  t.after(() => f.db.$client.close());
  await f.notes.add({ text: 'Dentista', forDay: '2026-01-06' }, 'desk');
  await f.change();
  assert.equal(f.calls(), 1);
  f.setOnline(false);
  f.setClock(new Date(2026, 0, 6, 8));
  await f.brief.ensureToday();
  assert.equal(f.calls(), 1);
  assert.deepEqual(
    f.inbox.list().map((row) => row.summary),
    ['Preparato 1'],
  );
});

void test('A2: a note changed after preparing, model off: the plain list is sent', async (t) => {
  const f = prepared();
  t.after(() => f.db.$client.close());
  await f.notes.add({ text: 'Dentista', forDay: '2026-01-06' }, 'desk');
  await f.change();
  await f.notes.add({ text: 'Comprare il pane', forDay: '2026-01-06' }, 'desk');
  f.setOnline(false);
  f.setClock(new Date(2026, 0, 6, 8));
  await f.brief.ensureToday();
  const rows = f.inbox.list();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]?.summary.split('\n').toSorted(), ['Comprare il pane', 'Dentista']);
});

void test('A3: several changes with the model on cost one rewrite after 10 minutes of quiet', async (t) => {
  const f = prepared();
  t.after(() => f.db.$client.close());
  for (const text of ['Uno', 'Due', 'Tre']) {
    await f.notes.add({ text, forDay: '2026-01-06' }, 'desk');
    notifyDataChange(f.db, 'notes.add');
  }
  assert.equal(f.quietTimers().length, 1);
  assert.equal(f.calls(), 0);
  await f.change();
  assert.equal(f.calls(), 1);
});

void test('A4: before noon of the day before nothing is prepared', async (t) => {
  const f = prepared();
  t.after(() => f.db.$client.close());
  f.setClock(new Date(2026, 0, 5, 8));
  await f.brief.ensureToday();
  const afterDelivery = f.calls();
  f.setClock(new Date(2026, 0, 5, 11));
  await f.notes.add({ text: 'Dentista', forDay: '2026-01-06' }, 'desk');
  await f.change();
  assert.equal(f.calls(), afterDelivery);
});

void test('A5: one Inbox row per day whichever version is sent', async (t) => {
  const f = prepared();
  t.after(() => f.db.$client.close());
  await f.notes.add({ text: 'Dentista', forDay: '2026-01-06' }, 'desk');
  await f.change();
  f.setClock(new Date(2026, 0, 6, 8));
  await f.brief.ensureToday();
  f.setOnline(false);
  await f.notes.add({ text: 'Altro', forDay: '2026-01-06' }, 'desk');
  await f.brief.refresh();
  assert.equal(f.inbox.list().length, 1);
});

void test('delivery: the server sends the Brief at the hour of that weekday, and catches up after a late start', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  // 2026-01-05 is a Monday.
  let clock = new Date(2026, 0, 5, 7);
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const inbox = createInbox({ db, now: () => clock.getTime() });
  const hours = { monday: 10, tuesday: 8, wednesday: 9, thursday: 9, friday: 9, saturday: 9, sunday: 9 };
  const make = () =>
    createBrief({
      db,
      config: config.assistant,
      now: () => clock,
      log: quiet,
      inbox: scopeInboxWriter(inbox.writer, 'calendar'),
      hours,
      schedule: (fn, ms) => {
        const timer = { fn, ms, live: true };
        timers.push(timer);
        return () => {
          timer.live = false;
        };
      },
      llm: testLlm(async () => {
        throw peerOffline();
      }),
    });
  const brief = make();
  brief.start();
  const live = () => timers.filter((timer) => timer.live);
  // Monday 07:00: noon in 5 h, delivery at Monday's 10:00 in 3 h, no catch-up before the hour.
  assert.deepEqual(
    live()
      .map((timer) => timer.ms)
      .toSorted((a, b) => a - b),
    [3 * 3_600_000, 5 * 3_600_000],
  );
  const delivery = live().find((timer) => timer.ms === 3 * 3_600_000);
  assert.ok(delivery);
  clock = new Date(2026, 0, 5, 10);
  delivery.live = false;
  delivery.fn();
  for (let i = 0; i < 20; i++) await setImmediate();
  assert.deepEqual(
    inbox.list().map((row) => row.summary),
    ['Oggi niente in calendario e nessun Post-it.'],
  );
  // Re-armed for Tuesday's 08:00: 22 h after Monday 10:00.
  assert.ok(live().some((timer) => timer.ms === 22 * 3_600_000));
  await brief.close();

  // A server started on Tuesday at 11:00, after Tuesday's hour, with no Brief yet: one catch-up in a minute.
  clock = new Date(2026, 0, 6, 11);
  timers.length = 0;
  const late = make();
  late.start();
  const catchUp = live().find((timer) => timer.ms === 60_000);
  assert.ok(catchUp);
  catchUp.fn();
  for (let i = 0; i < 20; i++) await setImmediate();
  assert.equal(inbox.list().length, 2);
  await late.close();
});

void test('empty day writes one-line Brief and makes zero model calls across ensureToday, refresh and prepare', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let clock = new Date(2026, 0, 5, 15);
  let calls = 0;
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const inbox = createInbox({ db, now: () => clock.getTime() });
  const brief = createBrief({
    db,
    config: config.assistant,
    now: () => clock,
    log: quiet,
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    schedule: (fn, ms) => {
      const timer = { fn, ms, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    llm: testLlm(async () => {
      calls++;
      return response();
    }),
  });
  brief.start();

  // Trigger preparation on an empty tomorrow: 0 model calls.
  notifyDataChange(db, 'calendar.add');
  for (const timer of timers.filter((item) => item.live && item.ms === 10 * 60_000)) {
    timer.live = false;
    timer.fn();
  }
  for (let i = 0; i < 20; i++) await setImmediate();
  assert.equal(calls, 0);

  // Automatic delivery and forced refresh on an empty day: 0 model calls, fixed one-line summary.
  clock = new Date(2026, 0, 6, 8);
  const auto = await brief.ensureToday();
  assert.equal(calls, 0);
  assert.equal(auto.status, 'ready');
  assert.deepEqual(auto.bullets, ['Oggi niente in calendario e nessun Post-it.']);

  const forced = await brief.refresh();
  assert.equal(calls, 0);
  assert.equal(forced.status, 'ready');
  assert.deepEqual(forced.bullets, ['Oggi niente in calendario e nessun Post-it.']);
  assert.deepEqual(
    inbox.list().map((row) => row.summary),
    ['Oggi niente in calendario e nessun Post-it.'],
  );
  await brief.close();
});

void test('Brief answers through cloud lane when local engine is down', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const day = '2026-01-05';
  const now = new Date(2026, 0, 5, 9);
  await createNotes(db, () => now).add({ text: 'Comprare pane', forDay: day }, 'desk');
  const cloudUrl = 'https://cloud.test/v1';
  let localAttempts = 0;
  let cloudAttempts = 0;
  const assistantConfig: CoreConfig['assistant'] = {
    ...config.assistant,
    cloud: {
      mode: 'fallback',
      active: 'test',
      profiles: [
        {
          id: 'test',
          name: 'Test',
          url: cloudUrl,
          apiKey: 'sk-test',
          model: 'cloud-model',
          perMinute: 30,
          reasoning: 'default',
        },
      ],
    },
  };
  const brief = createBrief({
    db,
    config: assistantConfig,
    now: () => new Date(2026, 0, 5, 9),
    log: quiet,
    llm: testLlm(
      async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith(cloudUrl)) {
          cloudAttempts += 1;
          return Response.json({
            usage: { prompt_tokens: 40 },
            choices: [{ message: { content: JSON.stringify({ bullets: ['Comprare pane.'] }) } }],
          });
        }
        localAttempts += 1;
        throw new Error('connect ECONNREFUSED');
      },
      { config: assistantConfig },
    ),
  });

  const result = await brief.ensureToday();
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.bullets, ['Comprare pane.']);
  assert.deepEqual({ localAttempts, cloudAttempts }, { localAttempts: 1, cloudAttempts: 1 });
  await brief.close();
});

// Plan 245 C: the core no longer names calendar.brief.*; every Brief procedure must carry primaryOnly itself.
void test('every Brief procedure is denied to a remote caller', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const appRouter = router({
    calendar: router({
      brief: createBriefRouter(createBrief({ db, config: config.assistant, llm: null, log: quiet })),
    }),
  });
  // oxlint-disable-next-line no-underscore-dangle -- tRPC lists a router's procedures only through _def.
  const paths = Object.keys(appRouter._def.procedures);
  assert.ok(paths.length > 0);
  for (const path of paths) {
    const kind = path.endsWith('latest') ? 'query' : 'mutation';
    const decision = checkRemotePolicy({
      path,
      kind,
      router: appRouter,
      allowedModules: new Set(['calendar']),
      policy: DEFAULT_REMOTE_POLICY,
    });
    assert.equal(decision.allowed, false, path);
  }
});

// Plan 245 C: the core announces every mutation; only calendar and notes changes re-arm the prepared Brief.
void test('a mutation outside calendar and notes does not re-arm the prepared Brief', (t) => {
  const f = prepared();
  t.after(() => f.db.$client.close());
  notifyDataChange(f.db, 'audio.setVolume');
  assert.equal(f.quietTimers().length, 0);
  notifyDataChange(f.db, 'calendar.add');
  assert.equal(f.quietTimers().length, 1);
});

void test('brief.latest is refused to an agent when a module the Brief gathers is closed to it', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const capabilities = createCapabilityRegistry();
  capabilities.register('brief:garden', { items: () => [] });
  capabilities.register('brief:lavoro', { items: () => [] });
  const brief = createBrief({ db, config: config.assistant, llm: null, log: quiet, capabilities });
  const routes = createBriefRouter(brief);
  const base = {
    db,
    files,
    jobs,
    config,
    run: createFakeDesktop(),
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
    client: { kind: 'agent', agentId: 1, name: 'Test' } as const,
  };
  const chat = { kind: 'agent', agentId: 0, name: 'assistente' } as const;
  const owner = { kind: 'loopback' } as const;
  const closed = (module: string) => ({ ...config, mcp: { ...config.mcp, closedModules: [module] } });
  const chatClosed = (module: string) => ({ ...config, privacy: { ...config.privacy, closedToAssistant: [module] } });
  const latest = (over: Partial<Context>) => routes.createCaller({ ...base, ...over }).latest();

  for (const module of ['notes', 'garden', 'mail'])
    await assert.rejects(latest({ config: closed(module) }), {
      code: 'FORBIDDEN',
      message: new RegExp(`"${module}" is closed to agents`, 'u'),
    });
  await assert.rejects(latest({ config: closed('notes'), client: owner, agentRequest: true }), { code: 'FORBIDDEN' });
  await assert.rejects(latest({ config: chatClosed('garden'), client: chat }), { code: 'FORBIDDEN' });
  assert.equal((await latest({ config: closed('garden'), client: chat })).status, 'idle');
  assert.equal((await latest({ config: closed('audio') })).status, 'idle');
  assert.equal((await latest({ config: closed('notes'), client: owner })).status, 'idle');
});

void test('brief.latest is refused to an agent when a module declared in a source reads list is closed', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const capabilities = createCapabilityRegistry();
  capabilities.register('brief:meetings', { items: () => [], reads: ['garden'] });
  const brief = createBrief({ db, config: config.assistant, llm: null, log: quiet, capabilities });
  const routes = createBriefRouter(brief);
  const base = {
    db,
    files,
    jobs,
    config,
    run: createFakeDesktop(),
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
    client: { kind: 'agent', agentId: 1, name: 'Test' } as const,
  };
  const chat = { kind: 'agent', agentId: 0, name: 'assistente' } as const;
  const closed = (module: string) => ({ ...config, mcp: { ...config.mcp, closedModules: [module] } });
  const chatClosed = (module: string) => ({ ...config, privacy: { ...config.privacy, closedToAssistant: [module] } });
  const latest = (over: Partial<Context>) => routes.createCaller({ ...base, ...over }).latest();

  await assert.rejects(latest({ config: closed('garden') }), {
    code: 'FORBIDDEN',
    message: /"garden" is closed to agents/u,
  });
  await assert.rejects(latest({ config: chatClosed('garden'), client: chat }), { code: 'FORBIDDEN' });
  await assert.rejects(latest({ config: closed('meetings') }), {
    code: 'FORBIDDEN',
    message: /"meetings" is closed to agents/u,
  });
  assert.equal((await latest({ config: closed('audio') })).status, 'idle');
});
