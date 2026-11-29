import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordAboutSchema } from './record-ref.ts';
void test('typed refs accept module-owned opaque keys, reject hrefs, controls and invalid sources', () => {
  assert.deepEqual(recordAboutSchema.parse({ source: 'study-days', id: 'plan/C03', title: 'Day' }), {
    source: 'study-days',
    id: 'plan/C03',
    title: 'Day',
  });
  for (const value of [
    { source: 'javascript:alert(1)', id: '1', title: 'Bad' },
    { source: 'study-days', id: '\n', title: 'Bad' },
    { source: 'study-days', id: 'plan/C03', title: 'Day', href: 'javascript:alert(1)' },
  ])
    assert.equal(recordAboutSchema.safeParse(value).success, false);
});
