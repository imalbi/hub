import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { createServer } from 'vite';

const web = fileURLToPath(new URL('..', import.meta.url));

// Vite (dev, build, e2e) and `pnpm i18n` write the same `src/paraglide`: what Vite leaves there must load in Node, or
// `pnpm check` goes red whenever another session runs a dev server or the e2e queue.
void test('the messages Vite generates load in plain Node', async (t) => {
  const outdir = mkdtempSync(join(web, 'node_modules/.paraglide-test-'));
  t.after(() => rmSync(outdir, { recursive: true, force: true }));
  const server = await createServer({
    configFile: false,
    root: web,
    logLevel: 'silent',
    cacheDir: join(outdir, '.vite'),
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
    plugins: [paraglideVitePlugin({ project: './project.inlang', outdir })],
  });
  await server.close();
  const messages: { m: { calendar_chip: () => string } } = await import(
    pathToFileURL(join(outdir, 'messages.js')).href
  );
  assert.equal(messages.m.calendar_chip(), 'Calendario');
  // Vite drops the declarations by default, which would break a typecheck running next to it.
  assert.equal(existsSync(join(outdir, 'messages.d.ts')), true);
});
