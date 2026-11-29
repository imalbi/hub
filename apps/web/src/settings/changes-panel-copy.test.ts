import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { compile } from '@inlang/paraglide-js';

void test('Italian Inspector count messages agree at zero, one and two', async () => {
  const outdir = await mkdtemp(join(tmpdir(), 'hub-inspector-copy-'));
  try {
    await compile({
      project: fileURLToPath(new URL('../../project.inlang', import.meta.url)),
      outdir,
      outputStructure: 'message-modules',
      strategy: ['baseLocale'],
    });
    const m: typeof import('../paraglide/messages.js') = await import(pathToFileURL(join(outdir, 'messages.js')).href);
    const actual = [0, 1, 2].map((count) => ({
      matches: m.json_matches({ count }),
      changed: m.json_changed({ count }),
      added: m.json_added({ count }),
      removed: m.json_removed({ count }),
      unchanged: m.json_unchanged({ count }),
      items: m.json_items({ count }),
      keys: m.json_keys({ count }),
      more: [0, 1, 2].map((left) => m.json_show_more({ shown: count, left })),
    }));
    assert.deepEqual(
      actual,
      [0, 1, 2].map((count) => ({
        matches: `${count} ${count === 1 ? 'corrispondenza' : 'corrispondenze'}`,
        changed: `${count} ${count === 1 ? 'modificato' : 'modificati'}`,
        added: `${count} ${count === 1 ? 'aggiunto' : 'aggiunti'}`,
        removed: `${count} ${count === 1 ? 'rimosso' : 'rimossi'}`,
        unchanged: `${count} ${count === 1 ? 'invariato' : 'invariati'}`,
        items: `${count} ${count === 1 ? 'elemento' : 'elementi'}`,
        keys: `${count} ${count === 1 ? 'chiave' : 'chiavi'}`,
        more: [0, 1, 2].map(
          (left) =>
            `Mostra ${count === 1 ? 'altro' : 'altri'} ${count}, ${left === 1 ? 'ne resta' : 'ne restano'} ${left}`,
        ),
      })),
    );
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
});
