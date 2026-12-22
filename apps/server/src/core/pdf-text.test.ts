import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Run } from './exec.ts';
import { pdfText } from './pdf-text.ts';

async function fixture(t: test.TestContext, bytes = 'invented PDF bytes') {
  const dir = await mkdtemp(join(tmpdir(), 'hub-pdf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'dispensa.pdf');
  await writeFile(file, bytes);
  return file;
}
const answers =
  (stdout: string, code = 0): Run =>
  async () => ({ stdout, stderr: '', code });
const present = () => true;

void test('text comes back per page, numbered by position, an empty page keeps its place', async (t) => {
  const file = await fixture(t);
  const calls: string[][] = [];
  const run: Run = async (bin, args) => {
    calls.push([bin, ...args]);
    // pdftotext ends every page with a form feed, the last one included.
    return { stdout: 'Prima pagina\n\f\fTerza pagina\n\f', stderr: '', code: 0 };
  };
  assert.deepEqual(await pdfText(file, run, { hasTool: present }), {
    ok: true,
    pages: ['Prima pagina', '', 'Terza pagina'],
  });
  await pdfText(file, run, { hasTool: present, maxPages: 40 });
  assert.deepEqual(calls, [
    ['pdftotext', '-enc', 'UTF-8', file, '-'],
    ['pdftotext', '-enc', 'UTF-8', '-l', '40', file, '-'],
  ]);
});

void test('every failure has a name', async (t) => {
  const file = await fixture(t);
  assert.deepEqual(await pdfText(file, answers('', -1), { hasTool: () => false }), {
    ok: false,
    reason: 'missing-tool',
  });
  // The tool is there and refuses the file (damaged, or a timeout): not the same thing as a missing program.
  assert.deepEqual(await pdfText(file, answers('', 1), { hasTool: present }), { ok: false, reason: 'unreadable' });
  assert.deepEqual(await pdfText(file, answers(' \n\f\n\f'), { hasTool: present }), { ok: false, reason: 'no-text' });
  let ran = false;
  const never: Run = async () => {
    ran = true;
    return { stdout: 'x', stderr: '', code: 0 };
  };
  assert.deepEqual(await pdfText(file, never, { hasTool: present, maxBytes: 4 }), { ok: false, reason: 'too-large' });
  assert.equal(ran, false);
  assert.deepEqual(await pdfText(`${file}.gone`, never, { hasTool: present }), { ok: false, reason: 'unreadable' });
});
