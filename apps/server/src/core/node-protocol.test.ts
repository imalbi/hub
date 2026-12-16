import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NODE_PROTOCOL, parsePrimaryFrame, parseSecondaryFrame } from './node-protocol.ts';
import { strataUrl } from './llm-http.ts';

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

void test('R1: NODE_PROTOCOL is 6 and notify, caelestia, and llm-fetch/llm-res frames parse', () => {
  assert.equal(NODE_PROTOCOL, 6);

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
      url: strataUrl,
      method: 'POST',
      contentType: 'application/json',
      body: '{"model":"test"}',
    }),
  );
  assert.deepEqual(llmFetch, {
    t: 'llm-fetch',
    reqId: 'req-1',
    url: strataUrl,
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
    parsePrimaryFrame(JSON.stringify({ t: 'llm-fetch', reqId: 'req-1', url: strataUrl, method: 'DELETE' })),
    null,
  );
  assert.equal(
    parsePrimaryFrame(JSON.stringify({ t: 'llm-fetch', reqId: 'req-1', url: strataUrl, method: 'GET', extra: 1 })),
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
