import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readOffsite, recordOffsite } from './offsite.ts';

void test('the last copy outside home is kept as a time, the newest one, and an unreadable file says never', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-offsite-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'backups');
  assert.equal(await readOffsite(dir), null);
  await recordOffsite(dir, 2000);
  await recordOffsite(dir, 1000);
  assert.equal(await readOffsite(dir), 2000);
  for (const content of ['not json', '{"at":"yesterday"}', '{"at":-1}']) {
    await writeFile(join(dir, 'offsite.json'), content);
    assert.equal(await readOffsite(dir), null);
  }
});
