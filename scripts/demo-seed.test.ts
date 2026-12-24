import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildServer } from '../apps/server/src/server.ts'; // guard-private: allow Repository import path
import { createFakeDesktop } from '../apps/server/src/testing/fake-desktop.ts'; // guard-private: allow Repository import path
import { buildDemoSeed, seedDemo } from './demo-seed.ts';

// 2026-12-21 is Monday; covers all 7 weekdays.
const WEEK = [
  '2026-12-21',
  '2026-12-22',
  '2026-12-23',
  '2026-12-24',
  '2026-12-25',
  '2026-12-26',
  '2026-12-27',
] as const;

type CalendarRow = { day: string; start: string | null; end: string | null; title: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readResultData(body: unknown): unknown[] {
  assert.ok(isRecord(body) && isRecord(body.result) && Array.isArray(body.result.data), 'expected tRPC array result');
  return body.result.data;
}

function readCalendarRows(body: unknown): CalendarRow[] {
  return readResultData(body).map((row) => {
    assert.ok(isRecord(row), 'expected calendar event object');
    assert.ok(typeof row.day === 'string', 'expected string day');
    assert.ok(typeof row.title === 'string', 'expected string title');
    assert.ok(row.start === null || typeof row.start === 'string', 'expected nullable string start');
    assert.ok(row.end === null || typeof row.end === 'string', 'expected nullable string end');
    return { day: row.day, start: row.start, end: row.end, title: row.title };
  });
}

function addDays(day: string, offset: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function toMinutes(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

function overlaps(
  a: { start: string | null; end: string | null },
  b: { start: string | null; end: string | null },
): boolean {
  if (!a.start || !b.start) return false;
  const aStart = toMinutes(a.start);
  const aEnd = a.end ? toMinutes(a.end) : aStart + 60;
  const bStart = toMinutes(b.start);
  const bEnd = b.end ? toMinutes(b.end) : bStart + 60;
  return aStart < bEnd && bStart < aEnd;
}

void test('demo seed covers all 7 weekdays with non-empty first three days, valid times, one clash, and valid action inputs', async (t) => {
  for (const today of WEEK) {
    const seed = buildDemoSeed(today);
    assert.equal(seed.series.length, 1, `${today}: expected one weekly series`);
    assert.ok(seed.events.length >= 10 && seed.events.length <= 13, `${today}: expected about ten events`);
    assert.equal(seed.events.filter((e) => e.kind === 'shift').length, 1, `${today}: expected one relative shift`);
    assert.equal(seed.notes.length, 4, `${today}: expected four notes`);
    assert.ok(
      seed.notes.some((n) => n.forDay !== undefined && n.forDay !== today),
      `${today}: expected a note pinned to another day`,
    );

    for (const event of seed.events) {
      if (event.kind !== 'shift' && event.end) {
        assert.ok(event.start && event.end > event.start, `${today}: event ${event.title} ends before it starts`);
      }
    }

    const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
    t.after(() => app.close());

    for (const item of seed.series) {
      const res = await app.inject({
        method: 'POST',
        url: '/trpc/calendar.addSeries',
        headers: { 'content-type': 'application/json' },
        payload: item,
      });
      assert.equal(res.statusCode, 200, `${today} series ${item.title}: ${res.body}`);
    }
    for (const item of seed.events) {
      const res = await app.inject({
        method: 'POST',
        url: '/trpc/calendar.add',
        headers: { 'content-type': 'application/json' },
        payload: item,
      });
      assert.equal(res.statusCode, 200, `${today} event ${item.title}: ${res.body}`);
    }
    for (const item of seed.notes) {
      const res = await app.inject({
        method: 'POST',
        url: '/trpc/notes.add',
        headers: { 'content-type': 'application/json' },
        payload: item,
      });
      assert.equal(res.statusCode, 200, `${today} note ${item.text}: ${res.body}`);
    }

    const to = addDays(today, 13);
    const rangeRes = await app.inject({
      method: 'GET',
      url: `/trpc/calendar.range?input=${encodeURIComponent(JSON.stringify({ from: today, to, who: 'owner' }))}`,
    });
    assert.equal(rangeRes.statusCode, 200, `${today}: calendar.range failed`);
    const ownerEvents = readCalendarRows(rangeRes.json());

    for (const offset of [0, 1, 2]) {
      const targetDay = addDays(today, offset);
      assert.ok(
        ownerEvents.some((e) => e.day === targetDay),
        `${today}: day +${offset} (${targetDay}) is empty for owner`,
      );
    }

    let clashes = 0;
    for (let i = 0; i < ownerEvents.length; i++) {
      for (let j = i + 1; j < ownerEvents.length; j++) {
        const a = ownerEvents[i];
        const b = ownerEvents[j];
        if (a && b && a.day === b.day && overlaps(a, b)) clashes++;
      }
    }
    assert.equal(clashes, 1, `${today}: expected exactly one clash among owner events, got ${clashes}`);

    const notesRes = await app.inject({ method: 'GET', url: '/trpc/notes.open' });
    assert.equal(notesRes.statusCode, 200);
    assert.equal(readResultData(notesRes.json()).length, 4, `${today}: expected 4 open notes`);
  }
});

void test('seedDemo posts series, events and notes to /trpc over JSON', async () => {
  const calls: { url: string; method: string | undefined; contentType: string | null; body: string }[] = [];
  const seed = buildDemoSeed('2026-12-24');
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method,
      contentType: new Headers(init?.headers).get('content-type'),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return Response.json({ result: { data: { id: 'ok' } } });
  };

  await seedDemo('http://localhost:4199', { today: '2026-12-24', fetchImpl });

  assert.equal(calls.length, seed.series.length + seed.events.length + seed.notes.length);
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.contentType, 'application/json');
    assert.ok(call.url.startsWith('http://localhost:4199/trpc/'));
  }
  assert.equal(calls.filter((c) => c.url.endsWith('/calendar.addSeries')).length, seed.series.length);
  assert.equal(calls.filter((c) => c.url.endsWith('/calendar.add')).length, seed.events.length);
  assert.equal(calls.filter((c) => c.url.endsWith('/notes.add')).length, seed.notes.length);
});

void test('seedDemo throws when a registry call fails', async () => {
  const fetchImpl: typeof fetch = async () => new Response('boom', { status: 400 });
  await assert.rejects(() => seedDemo('http://localhost:4199', { today: '2026-12-24', fetchImpl }), /400/);
});
