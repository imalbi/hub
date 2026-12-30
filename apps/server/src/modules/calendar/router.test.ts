import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { openDb } from '../../db/index.ts';
import { createDeviceSockets, createNodeSockets } from '../../core/auth.ts';
import { emptyConfig } from '../../core/config.ts';
import { streamSpawn } from '../../core/exec.ts';
import { createFiles } from '../../core/files.ts';
import { createJobRunner } from '../../core/jobs.ts';
import { buildServer } from '../../server.ts';
import { createFakeDesktop } from '../../testing/fake-desktop.ts';
import { createCalendar } from './calendar.ts';
import { createCalendarRouter } from './router.ts';

process.env.NODE_ENV = 'test';

const LAN = '192.0.2.7';
const eventList = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    day: z.string(),
    start: z.string().nullable(),
    end: z.string().nullable(),
    kind: z.enum(['event', 'shift']),
    person: z.string().nullable(),
    whose: z.string(),
    source: z.string(),
    seriesId: z.string().nullable(),
    seriesDay: z.string().nullable(),
  }),
);

function open() {
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
  const call = (path: string, payload: object, extra: { remoteAddress?: string; token?: string } = {}) =>
    app.inject({
      method: 'POST',
      url: `/trpc/${path}`,
      remoteAddress: extra.remoteAddress,
      headers: {
        'content-type': 'application/json',
        ...(extra.token ? { authorization: `Bearer ${extra.token}` } : {}),
      },
      payload,
    });
  const range = async (
    from: string,
    to: string,
    extra: { remoteAddress?: string; token?: string; who?: unknown } = {},
  ) => {
    const res = await app.inject({
      method: 'GET',
      url: `/trpc/calendar.range?input=${encodeURIComponent(JSON.stringify({ from, to, who: extra.who ?? 'all' }))}`,
      remoteAddress: extra.remoteAddress,
      headers: extra.token ? { authorization: `Bearer ${extra.token}` } : {},
    });
    return { status: res.statusCode, events: res.statusCode === 200 ? eventList.parse(res.json().result.data) : [] };
  };
  return { app, call, range };
}

void test('events are added, changed, removed and restored; bad input is refused', async (t) => {
  const { app, call, range } = open();
  t.after(() => app.close());
  assert.equal(
    (await call('calendar.add', { title: '  Dentista ', day: '2026-11-18', start: '16:30' })).statusCode,
    200,
  );
  assert.equal(
    (await call('calendar.add', { title: 'Cena', day: '2026-11-18', start: '08:00', end: '09:30' })).statusCode,
    200,
  );
  assert.equal((await call('calendar.add', { title: 'Giornata', day: '2026-11-18' })).statusCode, 200);
  assert.equal((await call('calendar.add', { title: 'Fuori', day: '2026-12-01' })).statusCode, 200);
  const { events } = await range('2026-11-01', '2026-11-30');
  // A day with no time leads, then by start time.
  assert.deepEqual(
    events.map(({ title, start }) => [title, start]),
    [
      ['Giornata', null],
      ['Cena', '08:00'],
      ['Dentista', '16:30'],
    ],
  );
  assert.equal(events[0]?.source, 'desk');
  for (const bad of [
    { title: '   ', day: '2026-11-18' },
    { title: 'x'.repeat(121), day: '2026-11-18' },
    { title: 'ok', day: '2026-02-30' },
    { title: 'ok', day: '2026-11-18', start: '25:00' },
    { title: 'ok', day: '2026-11-18', start: '9:00' },
    { title: 'ok', day: '2026-11-18', start: '10:00', end: '10:00' },
    { title: 'ok', day: '2026-11-18', start: '10:00', end: '09:00' },
    { title: 'ok', day: '2026-11-18', end: '09:00' },
  ])
    assert.equal((await call('calendar.add', bad)).statusCode, 400, JSON.stringify(bad));
  const dentist = events.find((event) => event.title === 'Dentista');
  assert.ok(dentist);
  assert.equal(
    (
      await call('calendar.update', {
        id: dentist.id,
        title: 'Dentista',
        day: '2026-11-19',
        start: '17:00',
        end: '18:00',
      })
    ).statusCode,
    200,
  );
  assert.deepEqual(
    (await range('2026-11-19', '2026-11-19')).events.map(({ title, start, end }) => [title, start, end]),
    [['Dentista', '17:00', '18:00']],
  );
  assert.equal((await call('calendar.remove', { id: dentist.id })).statusCode, 200);
  assert.equal((await range('2026-11-19', '2026-11-19')).events.length, 0);
  assert.equal((await call('calendar.restore', { id: dentist.id })).statusCode, 200);
  assert.equal((await range('2026-11-19', '2026-11-19')).events.length, 1);
  assert.equal((await call('calendar.remove', { id: 'missing' })).statusCode, 404);
});

void test('a shift keeps a person and may run past midnight; the range returns kind and person', async (t) => {
  const { app, call, range } = open();
  t.after(() => app.close());
  const night = {
    kind: 'shift',
    title: 'Turno',
    person: ' Persona A ',
    day: '2026-11-18',
    start: '22:00',
    end: '06:00',
  };
  assert.equal((await call('calendar.add', night)).statusCode, 200);
  assert.equal((await call('calendar.add', { ...night, start: '08:00', end: '08:00' })).statusCode, 200);
  assert.equal((await call('calendar.add', { title: 'Dentista', day: '2026-11-18', start: '09:00' })).statusCode, 200);
  const { events } = await range('2026-11-18', '2026-11-18');
  assert.deepEqual(
    events.map(({ kind, person, start, end }) => [kind, person, start, end]),
    [
      ['shift', 'Persona A', '08:00', '08:00'],
      ['event', null, '09:00', null],
      ['shift', 'Persona A', '22:00', '06:00'],
    ],
  );
  const shift = events[2];
  assert.ok(shift);
  assert.equal(
    (await call('calendar.update', { ...night, id: shift.id, person: 'Persona B', start: '23:00', end: '07:00' }))
      .statusCode,
    200,
  );
  assert.deepEqual(
    (await range('2026-11-18', '2026-11-18')).events
      .filter(({ kind }) => kind === 'shift')
      .map(({ person, start }) => [person, start]),
    [
      ['Persona A', '08:00'],
      ['Persona B', '23:00'],
    ],
  );
  // An update that does not name the kind keeps it: an agent changing a shift's hours must not turn it into an event.
  assert.equal(
    (await call('calendar.update', { id: shift.id, title: 'Turno', day: '2026-11-18', start: '21:00', end: '05:00' }))
      .statusCode,
    200,
  );
  const kept = (await range('2026-11-18', '2026-11-18')).events.find(({ id }) => id === shift.id);
  assert.deepEqual([kept?.kind, kept?.person, kept?.start], ['shift', 'Persona B', '21:00']);
  // Still a shift, so its end cannot be cleared, nor lost with a new start.
  for (const times of [{ start: '21:00', end: null }, { start: '22:00' }])
    assert.equal(
      (await call('calendar.update', { id: shift.id, title: 'Turno', day: '2026-11-18', ...times })).statusCode,
      400,
    );
  // Naming the kind turns it into an event; a person is a calendar now, so it goes with any kind.
  assert.equal(
    (
      await call('calendar.update', {
        id: shift.id,
        kind: 'event',
        title: 'Cena',
        day: '2026-11-18',
        person: 'Persona C',
      })
    ).statusCode,
    200,
  );
  const turned = (await range('2026-11-18', '2026-11-18')).events.find(({ id }) => id === shift.id);
  assert.deepEqual([turned?.kind, turned?.person], ['event', 'Persona C']);
  for (const bad of [
    { ...night, person: undefined },
    { ...night, person: '  ' },
    { ...night, person: 'x'.repeat(61) },
    { ...night, end: undefined },
    { ...night, start: undefined },
    { ...night, kind: 'meeting' },
  ])
    assert.equal((await call('calendar.add', bad)).statusCode, 400, JSON.stringify(bad));
  // Events still refuse an end before the start.
  assert.equal(
    (await call('calendar.add', { title: 'x', day: '2026-11-18', start: '10:00', end: '09:00' })).statusCode,
    400,
  );
});

void test('an agent adds an event over MCP and its source names the agent', async (t) => {
  const { app, range } = open();
  t.after(() => app.close());
  const response = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { accept: 'application/json, text/event-stream' },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'calendar.add', arguments: { title: 'Colloquio', day: '2026-11-20', start: '10:00' } },
    },
  });
  assert.equal(response.statusCode, 200);
  const [event] = (await range('2026-11-20', '2026-11-20')).events;
  assert.equal(event?.title, 'Colloquio');
  assert.equal(event?.source, 'agent:Locale');
});

void test('a paired phone reads the range but cannot write', async (t) => {
  const { app, call, range } = open();
  t.after(() => app.close());
  await call('calendar.add', { title: 'Visita', day: '2026-11-20' });
  const code = z
    .object({ result: z.object({ data: z.object({ code: z.string() }) }) })
    .parse((await call('pairing.createCode', {})).json()).result.data.code;
  const redeemed = await call('pairing.redeem', { code, deviceName: 'Test phone' }, { remoteAddress: LAN });
  const token = z.object({ result: z.object({ data: z.object({ token: z.string() }) }) }).parse(redeemed.json()).result
    .data.token;
  const phone = { remoteAddress: LAN, token };
  assert.equal((await range('2026-11-20', '2026-11-20', phone)).events.length, 1);
  assert.equal((await call('calendar.add', { title: 'Nope', day: '2026-11-20' }, phone)).statusCode, 403);
  assert.equal((await range('2026-11-20', '2026-11-20', { remoteAddress: LAN })).status, 401);
});

void test('weekly series validate rules and support occurrence edits, removal and restoration', async (t) => {
  const { app, call, range } = open();
  t.after(() => app.close());
  const input = {
    title: 'Turno',
    kind: 'shift',
    person: 'Persona A',
    fromDay: '2026-11-16',
    untilDay: null,
    days: [
      { weekday: 1, start: '09:00', end: '13:30' },
      { weekday: 2, start: '09:00', end: '17:00' },
    ],
  };
  assert.equal(
    (await call('calendar.addSeries', { ...input, days: [{ weekday: 1, start: '09:00', end: null }] })).statusCode,
    400,
  );
  assert.equal((await call('calendar.addSeries', { ...input, days: [input.days[0], input.days[0]] })).statusCode, 400);
  const added = await call('calendar.addSeries', input);
  assert.equal(added.statusCode, 200);
  const id = z.object({ result: z.object({ data: z.object({ id: z.string() }) }) }).parse(added.json()).result.data.id;
  const fields = {
    title: 'Altro',
    day: '2026-11-16',
    kind: 'shift',
    person: 'Persona B',
    start: '10:00',
    end: '14:00',
  };
  assert.equal((await call('calendar.editOccurrence', { seriesId: id, day: fields.day, fields })).statusCode, 200);
  let events = (await range('2026-11-16', '2026-11-17')).events;
  assert.deepEqual(
    events.map((event) => [event.day, event.person, event.seriesId, event.seriesDay]),
    [
      ['2026-11-16', 'Persona B', id, '2026-11-16'],
      ['2026-11-17', 'Persona A', id, '2026-11-17'],
    ],
  );
  assert.equal((await call('calendar.restoreOccurrence', { seriesId: id, day: fields.day })).statusCode, 200);
  events = (await range('2026-11-16', '2026-11-17')).events;
  assert.deepEqual(
    events.map((event) => [event.id, event.person]),
    [
      [`series:${id}:2026-11-16`, 'Persona A'],
      [`series:${id}:2026-11-17`, 'Persona A'],
    ],
  );
  assert.equal((await call('calendar.editOccurrence', { seriesId: id, day: '2026-11-16', fields })).statusCode, 200);
  assert.equal(
    (await call('calendar.editOccurrence', { seriesId: id, day: '2026-11-17', fields: null })).statusCode,
    200,
  );
  assert.equal((await range('2026-11-16', '2026-11-24')).events.length, 3);
  assert.equal((await call('calendar.removeSeries', { id })).statusCode, 200);
  events = (await range('2026-11-16', '2026-11-24')).events;
  assert.deepEqual(
    events.map((event) => [event.day, event.person, event.seriesId]),
    [['2026-11-16', 'Persona B', null]],
  );
  assert.equal((await call('calendar.restoreSeries', { id })).statusCode, 200);
  assert.equal((await range('2026-11-16', '2026-11-24')).events.length, 3);
  assert.equal((await call('calendar.updateSeries', { id, title: 'Nuovo' })).statusCode, 200);
  assert.equal((await range('2026-11-23', '2026-11-23')).events[0]?.title, 'Nuovo');
});

void test('cycle series validate offsets and overlaps, and skip or edit one pair of a day', async (t) => {
  const { app, call, range } = open();
  t.after(() => app.close());
  const input = {
    title: 'Turno',
    kind: 'shift',
    person: 'Persona B',
    fromDay: '2026-12-11',
    untilDay: null,
    every: 6,
    days: [
      { offset: 0, start: '07:00', end: '15:00' },
      { offset: 2, start: '07:00', end: '10:00' },
      { offset: 2, start: '15:00', end: '20:00' },
    ],
  };
  const bad = [
    { ...input, days: [{ offset: 6, start: '07:00', end: '15:00' }] },
    { ...input, days: [{ weekday: 1, start: '07:00', end: '15:00' }] },
    { ...input, days: [input.days[1], { offset: 2, start: '09:00', end: '16:00' }] },
    { ...input, every: 1 },
  ];
  for (const payload of bad) assert.equal((await call('calendar.addSeries', payload)).statusCode, 400);
  const added = await call('calendar.addSeries', input);
  assert.equal(added.statusCode, 200);
  const id = z.object({ result: z.object({ data: z.object({ id: z.string() }) }) }).parse(added.json()).result.data.id;
  const ids = async () => (await range('2026-12-13', '2026-12-13')).events.map((event) => event.id);
  assert.deepEqual(await ids(), [`series:${id}:2026-12-13`, `series:${id}:2026-12-13:1`]);
  const second = { seriesId: id, day: '2026-12-13:1' };
  assert.equal((await call('calendar.editOccurrence', { ...second, fields: null })).statusCode, 200);
  assert.deepEqual(await ids(), [`series:${id}:2026-12-13`]);
  assert.equal((await call('calendar.restoreOccurrence', second)).statusCode, 200);
  const fields = {
    title: 'Altro',
    day: '2026-12-13',
    kind: 'shift',
    person: 'Persona B',
    start: '16:00',
    end: '21:00',
  };
  assert.equal((await call('calendar.editOccurrence', { ...second, fields })).statusCode, 200);
  const edited = (await range('2026-12-13', '2026-12-13')).events;
  assert.deepEqual(
    edited.map((event) => [event.title, event.start, event.seriesDay]),
    [
      ['Turno', '07:00', '2026-12-13'],
      ['Altro', '16:00', '2026-12-13:1'],
    ],
  );
  assert.equal(
    (await call('calendar.editOccurrence', { seriesId: id, day: '2026-12-13:2', fields: null })).statusCode,
    400,
  );
  assert.equal((await call('calendar.updateSeries', { id, every: 2 })).statusCode, 400);
});

void test('monthly and yearly series validate their day and take the same edits as weekly ones', async (t) => {
  const { app, call, range } = open();
  t.after(() => app.close());
  const input = {
    title: 'Rata',
    kind: 'event',
    person: null,
    fromDay: '2027-01-01',
    untilDay: null,
    days: [{ monthDay: 31, start: '09:00', end: null }],
  };
  const pair = { start: null, end: null };
  const bad = [
    { ...input, every: 6 },
    { ...input, days: [{ monthDay: 32, ...pair }] },
    { ...input, days: [{ monthDay: 5, weekday: 1, ...pair }] },
    {
      ...input,
      days: [
        { monthDay: 5, ...pair },
        { monthDay: 20, ...pair },
      ],
    },
    { ...input, days: [{ month: 3, ...pair }] },
    { ...input, days: [{ month: 4, monthDay: 31, ...pair }] },
    { ...input, days: [{ month: 2, monthDay: 30, ...pair }] },
    {
      ...input,
      days: [
        { month: 3, monthDay: 3, ...pair },
        { monthDay: 3, start: '10:00', end: null },
      ],
    },
  ];
  for (const payload of bad)
    assert.equal((await call('calendar.addSeries', payload)).statusCode, 400, JSON.stringify(payload.days));
  assert.equal(
    (await call('calendar.addSeries', { ...input, days: [{ month: 2, monthDay: 29, ...pair }] })).statusCode,
    200,
  );
  const added = await call('calendar.addSeries', input);
  assert.equal(added.statusCode, 200);
  const id = z.object({ result: z.object({ data: z.object({ id: z.string() }) }) }).parse(added.json()).result.data.id;
  const days = async () =>
    (await range('2027-03-01', '2027-05-31')).events.filter((event) => event.seriesId === id).map((event) => event.day);
  assert.deepEqual(await days(), ['2027-03-31', '2027-04-30', '2027-05-31']);
  const april = { seriesId: id, day: '2027-04-30' };
  const fields = { title: 'Rata spostata', day: '2027-05-03' };
  assert.equal((await call('calendar.editOccurrence', { ...april, fields })).statusCode, 200);
  assert.deepEqual(await days(), ['2027-03-31', '2027-05-03', '2027-05-31']);
  assert.equal((await call('calendar.restoreOccurrence', april)).statusCode, 200);
  assert.equal((await call('calendar.editOccurrence', { ...april, fields: null })).statusCode, 200);
  assert.deepEqual(await days(), ['2027-03-31', '2027-05-31']);
  assert.equal(
    (await call('calendar.editOccurrence', { seriesId: id, day: '2027-04-29', fields: null })).statusCode,
    400,
  );
  assert.equal((await call('calendar.updateSeries', { id, untilDay: '2027-04-30' })).statusCode, 200);
  assert.deepEqual(await days(), ['2027-03-31']);
  assert.equal((await call('calendar.removeSeries', { id })).statusCode, 200);
  assert.deepEqual(await days(), []);
  assert.equal((await call('calendar.restoreSeries', { id })).statusCode, 200);
  assert.deepEqual(await days(), ['2027-03-31']);
});

void test('range bounds reject huge spans before calling the store while allowing a full year', async (t) => {
  const { app, call, range } = open();
  t.after(() => app.close());
  await call('calendar.add', { title: 'Capodanno', day: '2026-01-01' });
  const ok = await range('2026-01-01', '2026-12-31');
  assert.equal(ok.status, 200);
  assert.equal(ok.events.length, 1);

  const huge = await range('0100-01-01', '9999-12-31');
  assert.equal(huge.status, 400);

  const db = openDb(':memory:');
  const jobs = createJobRunner(db, streamSpawn, 1);
  const files = createFiles();
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const store = createCalendar(db);
  let storeCalls = 0;
  const caller = createCalendarRouter({
    ...store,
    range: (from, to, who) => {
      storeCalls++;
      return store.range(from, to, who);
    },
  }).createCaller({
    db,
    run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }),
    jobs,
    config: emptyConfig,
    files,
    client: { kind: 'loopback' },
    remoteAddress: '127.0.0.1',
    sockets: createDeviceSockets(),
    nodeSockets: createNodeSockets(),
    restart: () => false,
  });

  await assert.rejects(() => caller.range({ from: '0100-01-01', to: '9999-12-31', who: 'all' }), /400 days/);
  assert.equal(storeCalls, 0);
  await caller.range({ from: '2026-01-01', to: '2026-12-31', who: 'all' });
  assert.equal(storeCalls, 1);
});

void test('who picks the calendars: the owner by default, a person by name, all with each row marked', async (t) => {
  const { app, call, range } = open();
  t.after(() => app.close());
  await call('calendar.add', { title: 'Dentista', day: '2026-12-14', start: '10:00' });
  await call('calendar.add', {
    title: 'Turno',
    day: '2026-12-14',
    start: '08:00',
    end: '16:00',
    kind: 'shift',
    person: 'Elsa',
  });
  await call('calendar.add', { title: 'Cena', day: '2026-12-15', start: '20:00', person: 'elsa' });
  await call('calendar.addSeries', {
    title: 'Turni',
    kind: 'shift',
    person: 'ELSA',
    days: [{ weekday: 2, start: '08:00', end: '16:00' }],
    fromDay: '2026-12-01',
    untilDay: null,
  });
  const titles = async (who: unknown) =>
    (await range('2026-12-14', '2026-12-16', { who })).events.map(({ title, whose }) => `${title}:${whose}`);
  // The default is the owner's agenda, no matter how the shifts are stored.
  const bare = await app.inject({
    method: 'GET',
    url: `/trpc/calendar.range?input=${encodeURIComponent(JSON.stringify({ from: '2026-12-14', to: '2026-12-16' }))}`,
  });
  assert.deepEqual(
    eventList.parse(bare.json().result.data).map(({ title, whose }) => `${title}:${whose}`),
    ['Dentista:owner'],
  );
  assert.deepEqual(await titles(['Elsa']), ['Turno:Elsa', 'Turni:Elsa', 'Cena:Elsa']);
  assert.deepEqual(await titles(['owner', 'elsa']), ['Turno:Elsa', 'Dentista:owner', 'Turni:Elsa', 'Cena:Elsa']);
  assert.deepEqual(await titles('all'), ['Turno:Elsa', 'Dentista:owner', 'Turni:Elsa', 'Cena:Elsa']);
  assert.deepEqual(await titles(['Nessuno']), []);
  // Case-insensitive names share one calendar, and "owner" cannot be a person.
  assert.equal((await call('calendar.add', { title: 'x', day: '2026-12-14', person: 'Owner' })).statusCode, 400);
});

void test('update moves an event between calendars; null returns it to the owner', async (t) => {
  const { app, call, range } = open();
  t.after(() => app.close());
  await call('calendar.add', { title: 'Visita', day: '2026-12-14', start: '10:00', person: 'Marco' });
  const [event] = (await range('2026-12-14', '2026-12-14')).events;
  assert.ok(event);
  assert.equal(event.whose, 'Marco');
  const keep = { id: event.id, title: 'Visita', day: '2026-12-14', start: '11:00' };
  await call('calendar.update', keep);
  assert.equal((await range('2026-12-14', '2026-12-14')).events[0]?.whose, 'Marco');
  await call('calendar.update', { ...keep, person: null });
  assert.equal((await range('2026-12-14', '2026-12-14')).events[0]?.whose, 'owner');
});

const peopleList = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    tint: z.string(),
    showCalendar: z.boolean(),
    showToday: z.boolean(),
    showDeck: z.boolean(),
    showOverview: z.boolean(),
  }),
);

void test('the owner lists the people and switches one flag; nothing else changes', async (t) => {
  const { app, call } = open();
  t.after(() => app.close());
  await call('calendar.add', {
    title: 'Turno',
    day: '2026-12-14',
    kind: 'shift',
    start: '09:00',
    end: '13:30',
    person: 'Elsa',
  });
  await call('calendar.add', { title: 'Cena', day: '2026-12-14', person: 'Anna' });
  const list = async () => {
    const res = await app.inject({ method: 'GET', url: '/trpc/calendar.people' });
    assert.equal(res.statusCode, 200);
    return peopleList.parse(res.json().result.data);
  };
  const before = await list();
  assert.deepEqual(
    before.map(({ name, showCalendar, showToday, showDeck, showOverview }) => [
      name,
      showCalendar,
      showToday,
      showDeck,
      showOverview,
    ]),
    [
      ['Anna', true, true, true, true],
      ['Elsa', true, true, true, true],
    ],
  );
  const elsa = before.find((person) => person.name === 'Elsa');
  assert.ok(elsa);
  assert.equal((await call('calendar.updatePerson', { id: elsa.id, showToday: false })).statusCode, 200);
  assert.deepEqual(
    (await list()).map(({ name, showCalendar, showToday }) => [name, showCalendar, showToday]),
    [
      ['Anna', true, true],
      ['Elsa', true, false],
    ],
  );
  assert.equal((await call('calendar.updatePerson', { id: 'missing', showToday: true })).statusCode, 404);
  assert.equal((await call('calendar.updatePerson', { id: elsa.id, showToday: 'no' })).statusCode, 400);
});

void test('the people are for the owner: a paired phone is refused and an agent cannot see them', async (t) => {
  const { app, call } = open();
  t.after(() => app.close());
  await call('calendar.add', { title: 'Cena', day: '2026-12-14', person: 'Anna' });
  const code = z
    .object({ result: z.object({ data: z.object({ code: z.string() }) }) })
    .parse((await call('pairing.createCode', {})).json()).result.data.code;
  const redeemed = await call('pairing.redeem', { code, deviceName: 'Test phone' }, { remoteAddress: LAN });
  const token = z.object({ result: z.object({ data: z.object({ token: z.string() }) }) }).parse(redeemed.json()).result
    .data.token;
  const phone = { remoteAddress: LAN, token };
  const list = await app.inject({
    method: 'GET',
    url: '/trpc/calendar.people',
    remoteAddress: LAN,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(list.statusCode, 403);
  assert.equal((await call('calendar.updatePerson', { id: 'x', showToday: false }, phone)).statusCode, 403);
  const listed = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.body.includes('calendar_add'), true);
  assert.equal(listed.body.includes('calendar_people'), false);
  assert.equal(listed.body.includes('calendar_updatePerson'), false);
});

void test('editOccurrence keeps place, people includes removed event holders, and hard delete cascades participants', async (t) => {
  const { app, call } = open();
  t.after(() => app.close());
  const seriesRes = await call('calendar.addSeries', {
    title: 'Riunione',
    kind: 'event',
    person: null,
    days: [{ weekday: 1, start: '09:00', end: '10:00' }],
    fromDay: '2026-12-14',
    untilDay: null,
  });
  assert.equal(seriesRes.statusCode, 200);
  const seriesId = z.object({ result: z.object({ data: z.object({ id: z.string() }) }) }).parse(seriesRes.json()).result
    .data.id;
  assert.equal(
    (
      await call('calendar.editOccurrence', {
        seriesId,
        day: '2026-12-14',
        fields: { title: 'Riunione sede', day: '2026-12-14', start: '09:00', end: '10:00', place: 'Sala 2' },
      })
    ).statusCode,
    200,
  );
  const rangeRes = await app.inject({
    method: 'GET',
    url: `/trpc/calendar.range?input=${encodeURIComponent(JSON.stringify({ from: '2026-12-14', to: '2026-12-14', who: 'owner' }))}`,
  });
  assert.equal(rangeRes.statusCode, 200);
  const edited = z
    .array(z.looseObject({ id: z.string(), place: z.string().nullable() }))
    .parse(rangeRes.json().result.data)[0];
  assert.equal(edited?.place, 'Sala 2');
  assert.ok(edited?.id);
  // Attaching participants to the edited occurrence, then restoring it, cascades the hard delete.
  assert.equal((await call('calendar.setWith', { id: edited.id, people: ['Clizia'] })).statusCode, 200);
  assert.equal((await call('calendar.restoreOccurrence', { seriesId, day: '2026-12-14' })).statusCode, 200);
  const withRes = await app.inject({
    method: 'GET',
    url: `/trpc/calendar.withPeople?input=${encodeURIComponent(JSON.stringify({ from: '2026-12-14', to: '2026-12-14' }))}`,
  });
  assert.deepEqual(withRes.json().result.data, []);

  // A removed event's holder stays in calendar.people so Annulla preserves their flags.
  const annaRes = await call('calendar.add', { title: 'Visita', day: '2026-12-15', person: 'Anna' });
  const annaEventId = z.object({ result: z.object({ data: z.object({ id: z.string() }) }) }).parse(annaRes.json())
    .result.data.id;
  assert.equal((await call('calendar.remove', { id: annaEventId })).statusCode, 200);
  const peopleRes = await app.inject({ method: 'GET', url: '/trpc/calendar.people' });
  assert.deepEqual(
    z
      .array(z.looseObject({ name: z.string() }))
      .parse(peopleRes.json().result.data)
      .map((p) => p.name),
    ['Anna'],
  );
});

void test('an event that becomes a shift drops its people and its place, whoever makes the change', async (t) => {
  const { app, call } = open();
  t.after(() => app.close());
  const added = await call('calendar.add', { title: 'Cena', day: '2026-12-24', place: 'Da Ottone' });
  const id = z.object({ result: z.object({ data: z.object({ id: z.string() }) }) }).parse(added.json()).result.data.id;
  await call('calendar.setWith', { id, people: ['Clizia'] });
  const shift = { id, title: 'Turno', day: '2026-12-24', start: '09:00', end: '10:00', kind: 'shift', person: 'Nives' };
  assert.equal((await call('calendar.update', shift)).statusCode, 200);
  const read = async (path: string, input: object) =>
    (
      await app.inject({ method: 'GET', url: `/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}` })
    ).json().result.data;
  const span = { from: '2026-12-24', to: '2026-12-24' };
  assert.deepEqual(await read('calendar.withPeople', span), []);
  assert.equal((await read('calendar.range', { ...span, who: 'all' }))[0].place, null);
});
