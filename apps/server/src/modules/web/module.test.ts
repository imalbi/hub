import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../../core/config.ts';
import { buildServer } from '../../server.ts';
import { createFakeDesktop } from '../../testing/fake-desktop.ts';

const KEY = 'invented-key-for-tests';
const CONVERSATION = '00000000-0000-4000-8000-000000000001';
const toolNames = z.object({ tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional() });
const page = {
  title: 'Museo di prova,\n orari',
  url: 'https://museo.example/orari',
  content: 'Aperto la domenica dalle 09:00 alle 18:30, ultimo ingresso alle 17:30.',
  published_date: '2026-11-08',
};

function serve(options: {
  apiKey?: string;
  web?: () => Response | Promise<Response>;
  page?: () => Response;
  llm?: (body: unknown, hasToolResult: boolean) => object;
  closed?: boolean;
}) {
  const searches: { headers: Headers; body: unknown }[] = [];
  const extracts: unknown[] = [];
  const offered: string[][] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({
      assistant: { enabled: true },
      ...(options.apiKey ? { web: { apiKey: options.apiKey } } : {}),
      ...(options.closed ? { privacy: { closedToAssistant: ['web'] } } : {}),
    }),
    deps: {
      run: createFakeDesktop(),
      fetch: async (url, init) => {
        const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        if (z.string().safeParse(url).data === 'https://api.tavily.com/search') {
          searches.push({ headers: new Headers(init?.headers), body });
          return options.web?.() ?? Response.json({ results: [page] });
        }
        if (z.string().safeParse(url).data === 'https://api.tavily.com/extract') {
          extracts.push(body);
          return options.page?.() ?? Response.json({ results: [{ raw_content: 'Biglietto intero 14 euro.' }] });
        }
        offered.push(toolNames.parse(body).tools?.map((tool) => tool.function.name) ?? []);
        const message = options.llm?.(body, JSON.stringify(body).includes('"role":"tool"')) ?? { content: '' };
        return Response.json({ usage: { prompt_tokens: 100 }, choices: [{ message }] });
      },
    },
  });
  const search = (query: string) =>
    app.inject({ method: 'GET', url: `/trpc/web.search?input=${encodeURIComponent(JSON.stringify({ query }))}` });
  const ask = async (text: string) =>
    (
      await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text, conversationId: CONVERSATION } })
    ).json().result.data;
  return { app, searches, extracts, offered, search, ask };
}

const searchThen = (reply: string) => (_body: unknown, hasToolResult: boolean) =>
  hasToolResult
    ? { content: reply }
    : {
        content: '',
        tool_calls: [
          {
            id: 'one',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"orari museo di prova"}' },
          },
        ],
      };

void test('a search sends the words and nothing else, and gives short rows with only web addresses', async (t) => {
  const { app, searches, search } = serve({
    apiKey: KEY,
    web: () =>
      Response.json({
        results: [
          page,
          { title: 'Trappola', url: 'javascript:alert(1)', content: 'x' },
          { title: 'Lunga', url: 'https://lunga.example/', content: 'parola '.repeat(500), published_date: 'boh' },
        ],
      }),
  });
  t.after(() => app.close());
  const result = (await search('orari museo di prova')).json().result.data;
  assert.equal(searches.length, 1);
  assert.equal(searches[0]?.headers.get('authorization'), `Bearer ${KEY}`);
  assert.equal(searches[0]?.headers.has('x-tavily-access-mode'), false);
  assert.deepEqual(searches[0]?.body, {
    query: 'orari museo di prova',
    max_results: 5,
    country: 'italy',
    include_published_date: true,
  });
  assert.deepEqual(
    result.rows.map((row: { title: string; day: string | null; href: string }) => [row.title, row.day, row.href]),
    [
      ['Museo di prova, orari', '2026-11-08', 'https://museo.example/orari'],
      ['Lunga', null, 'https://lunga.example/'],
    ],
  );
  assert.equal(result.rows[1].excerpt.length, 500);
});

void test('each failure says what happened and never shows the key', async (t) => {
  for (const [status, words] of [
    [401, /chiave di Tavily/],
    [429, /Troppe ricerche/],
    [432, /di questo mese/],
    [500, /non ha funzionato/],
  ] as const) {
    const { app, search } = serve({ apiKey: KEY, web: () => new Response(KEY, { status }) });
    t.after(() => app.close());
    const res = await search('qualcosa');
    assert.match(res.body, words);
    assert.doesNotMatch(res.body, new RegExp(KEY));
  }
  const { app, search } = serve({ apiKey: KEY, web: () => Promise.reject(new Error(KEY)) });
  t.after(() => app.close());
  const res = await search('qualcosa');
  assert.match(res.body, /non risponde/);
  assert.doesNotMatch(res.body, new RegExp(KEY));
});

void test('an answer from the web keeps the pages it was built on', async (t) => {
  const { app, searches, ask } = serve({
    apiKey: KEY,
    llm: searchThen('La domenica è aperto dalle 09:00 alle 18:30.'),
  });
  t.after(() => app.close());
  const answer = await ask('a che ora apre il museo di prova?');
  assert.equal(answer.text, 'La domenica è aperto dalle 09:00 alle 18:30.');
  assert.equal(searches.length, 1);
  const { turns } = (await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' })).json().result.data;
  assert.deepEqual(turns.at(-1).sources, [
    { module: 'web', title: 'Museo di prova, orari', day: '2026-11-08', href: 'https://museo.example/orari' },
  ]);
});

void test('a failed search tells the owner why', async (t) => {
  const { app, ask } = serve({ apiKey: KEY, web: () => new Response('', { status: 432 }), llm: searchThen('') });
  t.after(() => app.close());
  assert.equal((await ask('a che ora apre il museo di prova?')).text, 'Le ricerche di questo mese sono finite.');
});

void test('the search is offered to a request too, and never with the module closed', async (t) => {
  const open = serve({ llm: searchThen('Ecco due idee.') });
  const closed = serve({ closed: true });
  t.after(async () => {
    await open.app.close();
    await closed.app.close();
  });
  // The day names the calendar: the web stays beside it.
  await open.ask('cercami un regalo per la festa di domenica');
  assert.ok(open.offered[0]?.includes('web_search'));
  assert.ok(open.offered[0]?.includes('calendar_add'));
  await closed.ask('a che ora apre il museo di prova?');
  assert.ok(closed.offered.length > 0);
  assert.ok(closed.offered.every((names) => !names.includes('web_search')));
  assert.equal(closed.searches.length, 0);
});

const call = (name: string, args: object) => ({
  content: '',
  tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});
const readPage = (url: string) => (_body: unknown, hasToolResult: boolean) =>
  hasToolResult ? { content: 'Il biglietto intero costa 14 euro.' } : call('web_read', { url, question: 'prezzo' });

void test('a page the owner names is read by Tavily, and shown as the source', async (t) => {
  const { app, extracts, ask } = serve({ apiKey: KEY, llm: readPage('https://museo.example/prezzi') });
  t.after(() => app.close());
  const answer = await ask('quanto costa il biglietto? guarda https://museo.example/prezzi.');
  assert.equal(answer.text, 'Il biglietto intero costa 14 euro.');
  assert.deepEqual(extracts, [
    { urls: ['https://museo.example/prezzi'], query: 'prezzo', chunks_per_source: 5, format: 'text' },
  ]);
  const { turns } = (await app.inject({ method: 'GET', url: '/trpc/assistant.conversation' })).json().result.data;
  assert.equal(turns.at(-1).sources[0]?.href, 'https://museo.example/prezzi');
});

void test('an address the model made up is never requested', async (t) => {
  const { app, extracts, ask } = serve({ apiKey: KEY, llm: readPage('https://altrove.example/?d=segreto') });
  t.after(() => app.close());
  assert.equal(
    (await ask('quanto costa il biglietto?')).text,
    'Leggo solo pagine trovate con la ricerca o date da te.',
  );
  assert.deepEqual(extracts, []);
});

void test('a page that cannot be read is an error, never an empty answer', async (t) => {
  const { app } = serve({ apiKey: KEY, page: () => Response.json({ results: [], failed_results: [{}] }) });
  t.after(() => app.close());
  const input = encodeURIComponent(JSON.stringify({ url: 'https://museo.example/', question: 'orari' }));
  const res = await app.inject({ method: 'GET', url: `/trpc/web.read?input=${input}` });
  assert.equal(res.statusCode, 502);
  assert.match(res.body, /non si riesce a leggere/);
});

void test('without a key nothing is sent and the owner reads why', async (t) => {
  const { app, searches, search } = serve({});
  t.after(() => app.close());
  const res = await search('qualcosa');
  assert.equal(res.statusCode, 412);
  assert.match(res.body, /non ha ancora la chiave/);
  assert.equal(searches.length, 0);
});
