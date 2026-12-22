import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CalendarEvent } from './days.ts';
import { calendarLines } from './today-lines.ts';

const base: CalendarEvent = {
  id: 'a',
  title: 'Dentista',
  day: '2026-12-14',
  start: '10:00',
  end: null,
  kind: 'event',
  person: null,
  place: null,
  whose: 'owner',
  source: 'desk',
  seriesId: null,
  seriesDay: null,
  series: null,
};

void test('Oggi: an owner event keeps the Calendario chip, a relative shift is the name chip and quiet', () => {
  const lines = calendarLines(
    [
      base,
      { ...base, id: 'b', title: 'Turno', kind: 'shift', person: 'Elsa', whose: 'Elsa', start: '09:00', end: '13:30' },
    ],
    'today',
  );
  assert.deepEqual(
    lines?.map(({ chip, text, quiet }) => [chip, text, quiet ?? false]),
    [
      ['Calendario', '10:00 Dentista', false],
      ['Elsa', '09:00-13:30 Turno', true],
    ],
  );
});

void test('Oggi: tomorrow with nothing says so, today with nothing is silent', () => {
  assert.equal(calendarLines([], 'today'), null);
  assert.equal(calendarLines([], 'tomorrow')?.[0]?.text, 'Nessun evento tuo');
});
