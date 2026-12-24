import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NODE_PROTOCOL, filterSearchBarRows, parsePrimaryFrame, parseSecondaryFrame } from './node-protocol.ts';
import { localUrl } from './llm-http.ts';

const validScheme = {
  mode: 'dark' as const,
  colors: {
    background: '#101418',
    foreground: '#e0e3e8',
    surface: '#1c2024',
    surfaceRaised: '#262a2f',
    muted: '#31353a',
    mutedForeground: '#c0c7cd',
    border: '#ffffff1a',
    primary: '#e0e3e8',
    primaryForeground: '#101418',
    accent: '#8ecff2',
    success: '#7dd69a',
    danger: '#ffb4ab',
  },
};

void test('R1: NODE_PROTOCOL is 8 and notify, caelestia, and llm-fetch/llm-res frames parse', () => {
  assert.equal(NODE_PROTOCOL, 8);

  const notify = parsePrimaryFrame(
    JSON.stringify({ t: 'notify', title: 'Concentrazione completata', body: '', sound: true }),
  );
  assert.deepEqual(notify, { t: 'notify', title: 'Concentrazione completata', body: '', sound: true });

  const caelestia = parseSecondaryFrame(JSON.stringify({ t: 'caelestia', scheme: validScheme }));
  assert.deepEqual(caelestia, { t: 'caelestia', scheme: validScheme });

  const caelestiaNull = parseSecondaryFrame(JSON.stringify({ t: 'caelestia', scheme: null }));
  assert.deepEqual(caelestiaNull, { t: 'caelestia', scheme: null });

  const llmFetch = parsePrimaryFrame(
    JSON.stringify({
      t: 'llm-fetch',
      reqId: 'req-1',
      url: localUrl,
      method: 'POST',
      contentType: 'application/json',
      body: '{"model":"test"}',
    }),
  );
  assert.deepEqual(llmFetch, {
    t: 'llm-fetch',
    reqId: 'req-1',
    url: localUrl,
    method: 'POST',
    contentType: 'application/json',
    body: '{"model":"test"}',
  });

  const llmResOk = parseSecondaryFrame(
    JSON.stringify({
      t: 'llm-res',
      reqId: 'req-1',
      ok: true,
      status: 200,
      contentType: 'application/json',
      body: '{"ok":true}',
    }),
  );
  assert.deepEqual(llmResOk, {
    t: 'llm-res',
    reqId: 'req-1',
    ok: true,
    status: 200,
    contentType: 'application/json',
    body: '{"ok":true}',
  });

  const llmResErr = parseSecondaryFrame(
    JSON.stringify({
      t: 'llm-res',
      reqId: 'req-1',
      ok: false,
      code: 'FORBIDDEN',
      message: 'LLM URL not allowed',
    }),
  );
  assert.deepEqual(llmResErr, {
    t: 'llm-res',
    reqId: 'req-1',
    ok: false,
    code: 'FORBIDDEN',
    message: 'LLM URL not allowed',
  });
});

void test('R1: notify with 121-char title and caelestia with bad hex color parse as null', () => {
  assert.equal(
    parsePrimaryFrame(JSON.stringify({ t: 'notify', title: 'a'.repeat(121), body: 'ok', sound: false })),
    null,
  );
  assert.equal(parsePrimaryFrame(JSON.stringify({ t: 'notify', title: '', body: 'ok', sound: false })), null);
  assert.equal(
    parsePrimaryFrame(JSON.stringify({ t: 'notify', title: 'ok', body: 'b'.repeat(301), sound: false })),
    null,
  );

  assert.equal(
    parseSecondaryFrame(
      JSON.stringify({
        t: 'caelestia',
        scheme: { ...validScheme, colors: { ...validScheme.colors, accent: 'not-hex' } },
      }),
    ),
    null,
  );

  assert.equal(
    parsePrimaryFrame(JSON.stringify({ t: 'llm-fetch', reqId: 'req-1', url: localUrl, method: 'DELETE' })),
    null,
  );
  assert.equal(
    parsePrimaryFrame(JSON.stringify({ t: 'llm-fetch', reqId: 'req-1', url: localUrl, method: 'GET', extra: 1 })),
    null,
  );
  assert.equal(
    parseSecondaryFrame(JSON.stringify({ t: 'llm-res', reqId: 'req-1', ok: true, status: 99, body: '' })),
    null,
  );
  assert.equal(
    parseSecondaryFrame(
      JSON.stringify({ t: 'llm-res', reqId: 'req-1', ok: false, code: 'FORBIDDEN', message: 'a'.repeat(301) }),
    ),
    null,
  );
});

void test('B1: assistant-ask, assistant-res, and bidirectional cancel frames validate strictly', () => {
  assert.deepEqual(
    parseSecondaryFrame(JSON.stringify({ t: 'assistant-ask', reqId: 'a-1', text: '  che ore sono  ' })),
    {
      t: 'assistant-ask',
      reqId: 'a-1',
      text: 'che ore sono',
    },
  );
  assert.deepEqual(parseSecondaryFrame(JSON.stringify({ t: 'cancel', reqId: 'a-1' })), { t: 'cancel', reqId: 'a-1' });
  assert.deepEqual(parsePrimaryFrame(JSON.stringify({ t: 'cancel', reqId: 'a-1' })), { t: 'cancel', reqId: 'a-1' });

  const answer = {
    steps: [{ path: 'calendar.range', label: 'Calendario', status: 'done' as const }],
    text: 'Hai Riunione alle 10:00.',
    historyId: 7,
  };
  assert.deepEqual(parsePrimaryFrame(JSON.stringify({ t: 'assistant-res', reqId: 'a-1', ok: true, answer })), {
    t: 'assistant-res',
    reqId: 'a-1',
    ok: true,
    answer,
  });
  assert.deepEqual(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'assistant-res',
        reqId: 'a-1',
        ok: false,
        code: 'PRECONDITION_FAILED',
        message: 'Peer node offline',
      }),
    ),
    {
      t: 'assistant-res',
      reqId: 'a-1',
      ok: false,
      code: 'PRECONDITION_FAILED',
      message: 'Peer node offline',
    },
  );

  assert.equal(parseSecondaryFrame(JSON.stringify({ t: 'assistant-ask', reqId: 'a-1', text: '' })), null);
  assert.equal(parseSecondaryFrame(JSON.stringify({ t: 'assistant-ask', reqId: 'a-1', text: '   ' })), null);
  assert.equal(parseSecondaryFrame(JSON.stringify({ t: 'assistant-ask', reqId: 'a-1', text: 'a'.repeat(301) })), null);
  assert.equal(
    parseSecondaryFrame(JSON.stringify({ t: 'assistant-ask', reqId: 'a-1', text: 'ciao', confirmed: true })),
    null,
  );
  assert.equal(
    parseSecondaryFrame(JSON.stringify({ t: 'assistant-ask', reqId: 'a-1', text: 'ciao', action: 'notes.add' })),
    null,
  );
  assert.equal(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'assistant-res',
        reqId: 'a-1',
        ok: false,
        code: 'TIMEOUT',
        message: 'x'.repeat(301),
      }),
    ),
    null,
  );
  assert.equal(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'assistant-res',
        reqId: 'a-1',
        ok: true,
        answer: { steps: [] },
        extra: 1,
      }),
    ),
    null,
  );
});

void test('186: report frames validate strictly', () => {
  assert.deepEqual(
    parseSecondaryFrame(
      JSON.stringify({
        t: 'report',
        action: 'music.recordPlayed',
        input: { id: 'abcdefghijk', title: 'Song', artist: 'Artist', cover: null, playedAt: 1000 },
      }),
    ),
    {
      t: 'report',
      action: 'music.recordPlayed',
      input: { id: 'abcdefghijk', title: 'Song', artist: 'Artist', cover: null, playedAt: 1000 },
    },
  );
  assert.deepEqual(parseSecondaryFrame(JSON.stringify({ t: 'report', action: 'music.ping' })), {
    t: 'report',
    action: 'music.ping',
  });
  assert.equal(parseSecondaryFrame(JSON.stringify({ t: 'report', action: '' })), null);
  assert.equal(parseSecondaryFrame(JSON.stringify({ t: 'report', action: 'music.recordPlayed', extra: 1 })), null);
  assert.equal(parsePrimaryFrame(JSON.stringify({ t: 'report', action: 'music.recordPlayed' })), null);
});

void test('A1: search-ask and search-res validate strictly and filter bad rows', () => {
  assert.deepEqual(parseSecondaryFrame(JSON.stringify({ t: 'search-ask', reqId: 's-1', query: '  entalpia  ' })), {
    t: 'search-ask',
    reqId: 's-1',
    query: 'entalpia',
  });
  assert.equal(parseSecondaryFrame(JSON.stringify({ t: 'search-ask', reqId: 's-1', query: '' })), null);
  assert.equal(parseSecondaryFrame(JSON.stringify({ t: 'search-ask', reqId: 's-1', query: '   ' })), null);
  assert.equal(parseSecondaryFrame(JSON.stringify({ t: 'search-ask', reqId: 's-1', query: 'a'.repeat(101) })), null);
  assert.equal(
    parseSecondaryFrame(JSON.stringify({ t: 'search-ask', reqId: 's-1', query: 'entalpia', module: 'study' })),
    null,
  );
  assert.equal(
    parseSecondaryFrame(JSON.stringify({ t: 'search-ask', reqId: 's-1', query: 'entalpia', limit: 20 })),
    null,
  );
  assert.equal(
    parseSecondaryFrame(JSON.stringify({ t: 'search-ask', reqId: 's-1', query: 'entalpia', extra: true })),
    null,
  );

  const validRow = {
    module: 'study',
    title: 'Dispensa entalpia',
    excerpt: 'Pagina 12 definizione di entalpia',
    day: '2026-12-20',
    href: '/desk?module=study&doc=d1',
  };
  assert.deepEqual(parsePrimaryFrame(JSON.stringify({ t: 'search-res', reqId: 's-1', ok: true, rows: [validRow] })), {
    t: 'search-res',
    reqId: 's-1',
    ok: true,
    rows: [validRow],
  });
  assert.deepEqual(
    parsePrimaryFrame(
      JSON.stringify({ t: 'search-res', reqId: 's-1', ok: false, code: 'TIMEOUT', message: 'Timed out' }),
    ),
    { t: 'search-res', reqId: 's-1', ok: false, code: 'TIMEOUT', message: 'Timed out' },
  );
  assert.equal(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'search-res',
        reqId: 's-1',
        ok: true,
        rows: [{ ...validRow, href: 'https://evil.example/phish' }],
      }),
    ),
    null,
  );
  assert.equal(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'search-res',
        reqId: 's-1',
        ok: true,
        rows: [{ ...validRow, href: '/desktop/fake' }],
      }),
    ),
    null,
  );
  assert.equal(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'search-res',
        reqId: 's-1',
        ok: true,
        rows: [{ ...validRow, href: 'javascript:alert(1)' }],
      }),
    ),
    null,
  );
  assert.equal(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'search-res',
        reqId: 's-1',
        ok: true,
        rows: [{ ...validRow, title: 't'.repeat(161) }],
      }),
    ),
    null,
  );
  assert.equal(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'search-res',
        reqId: 's-1',
        ok: true,
        rows: [{ ...validRow, excerpt: 'e'.repeat(201) }],
      }),
    ),
    null,
  );
  assert.equal(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'search-res',
        reqId: 's-1',
        ok: true,
        rows: Array.from({ length: 7 }, (_, i) => ({ ...validRow, title: `Row ${i}` })),
      }),
    ),
    null,
  );
  assert.equal(
    parsePrimaryFrame(
      JSON.stringify({
        t: 'search-res',
        reqId: 's-1',
        ok: true,
        rows: [{ ...validRow, extra: 1 }],
      }),
    ),
    null,
  );

  const filtered = filterSearchBarRows([
    { ...validRow, id: 'ignored-id', href: '/desk' },
    { ...validRow, title: 'Foreign', href: 'https://example.test/desk' },
    { ...validRow, title: 'Wrong prefix', href: '/deskfoo' },
    { ...validRow, title: 'x'.repeat(161), href: '/desk?m=1' },
    { ...validRow, excerpt: 'y'.repeat(201), href: '/desk?m=2' },
    { ...validRow, title: 'Valid path', href: '/desk/notes/1' },
    { ...validRow, title: 'Row 3', href: '/desk?m=3' },
    { ...validRow, title: 'Row 4', href: '/desk?m=4' },
    { ...validRow, title: 'Row 5', href: '/desk?m=5' },
    { ...validRow, title: 'Row 6', href: '/desk?m=6' },
    { ...validRow, title: 'Row 7', href: '/desk?m=7' },
  ]);
  assert.equal(filtered.length, 6);
  assert.deepEqual(
    filtered.map((row) => row.href),
    ['/desk', '/desk?m=1', '/desk?m=2', '/desk/notes/1', '/desk?m=3', '/desk?m=4'],
  );
  // A long text is cut, never a reason to lose the row.
  assert.equal(filtered[1]?.title.length, 160);
  assert.equal(filtered[2]?.excerpt.length, 200);
});
