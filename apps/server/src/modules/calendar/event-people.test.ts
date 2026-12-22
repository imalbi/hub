import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { buildServer } from '../../server.ts';
import { createFakeDesktop } from '../../testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';

const LAN = '192.0.2.7';
const DAY = '2026-12-26';
const TIMEOUT = { timeout: 20_000 };
const contactList = z.array(z.object({ id: z.string(), name: z.string() }).strict());
const withList = z.array(
  z
    .object({
      eventId: z.string(),
      title: z.string(),
      day: z.string(),
      start: z.string().nullable(),
      people: contactList,
    })
    .strict(),
);
const events = z.array(z.looseObject({ id: z.string(), title: z.string(), place: z.string().nullable() }));

function open() {
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
  type Extra = { remoteAddress?: string; token?: string };
  const headers = (token?: string): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {});
  const call = (path: string, payload: object, extra: Extra = {}) =>
    app.inject({
      method: 'POST',
      url: `/trpc/${path}`,
      remoteAddress: extra.remoteAddress,
      headers: { 'content-type': 'application/json', ...headers(extra.token) },
      payload,
    });
  const read = (path: string, input?: object, extra: Extra = {}) =>
    app.inject({
      method: 'GET',
      url: `/trpc/${path}${input ? `?input=${encodeURIComponent(JSON.stringify(input))}` : ''}`,
      remoteAddress: extra.remoteAddress,
      headers: headers(extra.token),
    });
  const data = async (path: string, input?: object) => {
    const res = await read(path, input);
    assert.equal(res.statusCode, 200, res.body);
    return res.json().result.data;
  };
  return {
    app,
    call,
    read,
    contacts: async () => contactList.parse(await data('calendar.contacts')),
    withPeople: async () => withList.parse(await data('calendar.withPeople', { from: DAY, to: DAY })),
    range: async () => events.parse(await data('calendar.range', { from: DAY, to: DAY })),
    add: async (payload: object) => {
      const res = await call('calendar.add', { title: 'Pranzo', day: DAY, ...payload });
      assert.equal(res.statusCode, 200, res.body);
      return z.object({ id: z.string() }).parse(res.json().result.data).id;
    },
  };
}

void test(
  'an event takes several people, reuses a known name whatever its case, creates a new one once',
  TIMEOUT,
  async (t) => {
    const hub = open();
    t.after(() => hub.app.close());
    const lunch = await hub.add({});
    const dinner = await hub.add({ title: 'Cena' });
    assert.equal(
      (await hub.call('calendar.setWith', { id: lunch, people: ['Nives', ' Ottone ', 'nives'] })).statusCode,
      200,
    );
    assert.equal((await hub.call('calendar.setWith', { id: dinner, people: ['NIVES'] })).statusCode, 200);
    assert.deepEqual(
      (await hub.contacts()).map(({ name }) => name),
      ['Nives', 'Ottone'],
    );
    const rows = await hub.withPeople();
    assert.deepEqual(
      rows.find((row) => row.eventId === lunch)?.people.map(({ name }) => name),
      ['Nives', 'Ottone'],
    );
    assert.deepEqual(
      rows.find((row) => row.eventId === dinner)?.people.map(({ name }) => name),
      ['Nives'],
    );

    // The list is replaced, not added to; an empty one clears it.
    await hub.call('calendar.setWith', { id: lunch, people: ['Ottone'] });
    assert.deepEqual(
      (await hub.withPeople()).find((row) => row.eventId === lunch)?.people.map(({ name }) => name),
      ['Ottone'],
    );
    await hub.call('calendar.setWith', { id: lunch, people: [] });
    assert.equal(
      (await hub.withPeople()).some((row) => row.eventId === lunch),
      false,
    );
  },
);

void test('a refused list changes nothing', TIMEOUT, async (t) => {
  const hub = open();
  t.after(() => hub.app.close());
  const id = await hub.add({});
  await hub.call('calendar.setWith', { id, people: ['Nives'] });
  assert.equal((await hub.call('calendar.setWith', { id: 'missing', people: ['Amos'] })).statusCode, 404);
  for (const people of [
    ['Amos', 'owner'],
    ['Amos', '  '],
    ['Amos', 'x'.repeat(61)],
    Array.from({ length: 21 }, (_, n) => `P${n}`),
  ])
    assert.equal((await hub.call('calendar.setWith', { id, people })).statusCode, 400, JSON.stringify(people));
  const shift = await hub.add({ kind: 'shift', person: 'Berenice', start: '08:00', end: '12:00' });
  assert.equal((await hub.call('calendar.setWith', { id: shift, people: ['Amos'] })).statusCode, 400);
  assert.deepEqual(
    (await hub.contacts()).map(({ name }) => name),
    ['Berenice', 'Nives'],
  );
  assert.deepEqual(
    (await hub.withPeople()).map((row) => row.eventId),
    [id],
  );
});

void test('a removed event leaves withPeople and Annulla brings its people back', TIMEOUT, async (t) => {
  const hub = open();
  t.after(() => hub.app.close());
  const id = await hub.add({});
  await hub.call('calendar.setWith', { id, people: ['Nives'] });
  await hub.call('calendar.remove', { id });
  assert.deepEqual(await hub.withPeople(), []);
  await hub.call('calendar.restore', { id });
  assert.equal((await hub.withPeople())[0]?.people[0]?.name, 'Nives');
});

void test(
  'being "Con chi" does not open a calendar: only holders of events are in calendar.people',
  TIMEOUT,
  async (t) => {
    const hub = open();
    t.after(() => hub.app.close());
    const names = async () =>
      z
        .array(z.looseObject({ name: z.string() }))
        .parse((await hub.read('calendar.people')).json().result.data)
        .map(({ name }) => name);
    const id = await hub.add({});
    await hub.call('calendar.setWith', { id, people: ['Nives'] });
    assert.deepEqual(await names(), []);
    await hub.add({ title: 'Visita', person: 'nives' });
    assert.deepEqual(await names(), ['Nives']);
    assert.equal((await hub.contacts()).length, 1);
  },
);

void test(
  'the place is optional text: kept by an update without it, cleared by null, at most 120 characters',
  TIMEOUT,
  async (t) => {
    const hub = open();
    t.after(() => hub.app.close());
    const id = await hub.add({ place: '  Da Ottone ' });
    const place = async () => (await hub.range()).find((event) => event.id === id)?.place;
    assert.equal(await place(), 'Da Ottone');
    await hub.call('calendar.update', { id, title: 'Pranzo lungo', day: DAY });
    assert.equal(await place(), 'Da Ottone');
    await hub.call('calendar.update', { id, title: 'Pranzo', day: DAY, place: null });
    assert.equal(await place(), null);
    assert.equal((await hub.call('calendar.add', { title: 'x', day: DAY, place: 'x'.repeat(121) })).statusCode, 400);
  },
);

void test(
  'participants stay with the owner: not in calendar.range, refused to a phone, unknown to agents',
  TIMEOUT,
  async (t) => {
    const hub = open();
    t.after(() => hub.app.close());
    const id = await hub.add({ place: 'Da Ottone' });
    await hub.call('calendar.setWith', { id, people: ['Nives'] });
    const range = await hub.read('calendar.range', { from: DAY, to: DAY, who: 'all' });
    assert.equal(range.body.includes('Da Ottone'), true);
    assert.equal(range.body.includes('Nives'), false);

    const code = z
      .object({ code: z.string() })
      .parse((await hub.call('pairing.createCode', {})).json().result.data).code;
    const redeemed = await hub.call('pairing.redeem', { code, deviceName: 'Test phone' }, { remoteAddress: LAN });
    const { token } = z.object({ token: z.string() }).parse(redeemed.json().result.data);
    const phone = { remoteAddress: LAN, token };
    assert.equal((await hub.read('calendar.contacts', undefined, phone)).statusCode, 403);
    assert.equal((await hub.read('calendar.withPeople', { from: DAY, to: DAY }, phone)).statusCode, 403);
    assert.equal((await hub.call('calendar.setWith', { id, people: [] }, phone)).statusCode, 403);

    const listed = await hub.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.body.includes('calendar_add'), true);
    for (const name of ['calendar_contacts', 'calendar_setWith']) assert.equal(listed.body.includes(name), false, name);
    for (const name of ['calendar_withPeople', 'calendar_addPeople'])
      assert.equal(listed.body.includes(name), true, name);
    assert.equal((await hub.call('calendar.addPeople', { id, people: ['Fosca'] }, phone)).statusCode, 403);
  },
);
