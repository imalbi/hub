import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dayAbove, openQuestion } from './chat-days.ts';

const at = (day: number, hour: number) => new Date(2026, 2, day, hour).toISOString();
const asked = { status: 'clarification', question: 'Quale?', startedAt: at(10, 9) };
const answered = { status: 'answered', question: null, startedAt: at(10, 10) };

void describe('openQuestion', async () => {
  await it('is the last turn when it has just asked', () => {
    assert.equal(openQuestion([answered, asked], new Date(2026, 2, 10, 9, 5).getTime()), asked);
  });
  await it('is not a question that other turns followed', () => {
    assert.equal(openQuestion([asked, answered], new Date(2026, 2, 10, 9, 5).getTime()), undefined);
  });
  await it('is not a question left there for days', () => {
    assert.equal(openQuestion([asked], new Date(2026, 2, 13, 9).getTime()), undefined);
  });
});

void describe('dayAbove', async () => {
  const turns = [asked, answered, { ...answered, startedAt: at(13, 8) }];
  await it('names a day once, when it changes', () => {
    assert.deepEqual(
      turns.map((_, index) => dayAbove(turns, index, '2026-03-13')),
      ['2026-03-10', undefined, '2026-03-13'],
    );
  });
  await it('says nothing above a conversation of today', () => {
    assert.equal(dayAbove(turns, 0, '2026-03-10'), undefined);
  });
});
