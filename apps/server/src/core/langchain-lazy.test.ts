import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

void test('the server is loaded without LangChain, which comes with the first question', () => {
  const server = new URL('../server.ts', import.meta.url).href;
  const script = `
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({ load: (url, context, next) => (loaded.push(url), next(url, context)) });
    await import(${JSON.stringify(server)});
    console.log(JSON.stringify({ all: loaded.length, langchain: loaded.filter((url) => /langchain|langsmith/.test(url)) }));
    process.exit();
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  const { all, langchain }: { all: number; langchain: string[] } = JSON.parse(output);
  assert.ok(all > 100);
  assert.deepEqual(langchain, []);
});
