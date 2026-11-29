import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { localDay } from './day.ts';

void test('localDay pads a local calendar date without converting to UTC', () => {
  assert.equal(localDay(new Date(2026, 0, 2, 0, 0)), '2026-01-02');
  assert.equal(localDay(new Date(2026, 0, 2, 23, 59, 59)), '2026-01-02');
});

const instants = [
  '2026-03-28T23:30:00Z',
  '2026-03-29T00:59:59Z',
  '2026-03-29T01:00:00Z',
  '2026-10-25T00:30:00Z',
  '2026-10-25T01:30:00Z',
  '2026-12-31T23:30:00Z',
];
const cases: Record<string, string[]> = {
  UTC: ['2026-03-28', '2026-03-29', '2026-03-29', '2026-10-25', '2026-10-25', '2026-12-31'],
  'Europe/Rome': ['2026-03-29', '2026-03-29', '2026-03-29', '2026-10-25', '2026-10-25', '2027-01-01'],
  'America/New_York': ['2026-03-28', '2026-03-28', '2026-03-28', '2026-10-24', '2026-10-24', '2026-12-31'],
  'Pacific/Kiritimati': ['2026-03-29', '2026-03-29', '2026-03-29', '2026-10-25', '2026-10-25', '2027-01-01'],
};
for (const [TZ, expected] of Object.entries(cases)) {
  void test(`localDay respects midnight, year and DST boundaries in ${TZ}`, () => {
    const script = `import { localDay } from ${JSON.stringify(new URL('./day.ts', import.meta.url).href)};
      console.log(JSON.stringify(${JSON.stringify(instants)}.map(at => localDay(new Date(at)))));`;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(output), expected);
  });
}
