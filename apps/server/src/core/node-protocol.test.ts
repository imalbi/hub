import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NODE_PROTOCOL, parsePrimaryFrame, parseSecondaryFrame } from './node-protocol.ts';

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

void test('R1: NODE_PROTOCOL is 2 and both notify and caelestia frames parse', () => {
  assert.equal(NODE_PROTOCOL, 2);

  const notify = parsePrimaryFrame(
    JSON.stringify({ t: 'notify', title: 'Concentrazione completata', body: '', sound: true }),
  );
  assert.deepEqual(notify, { t: 'notify', title: 'Concentrazione completata', body: '', sound: true });

  const caelestia = parseSecondaryFrame(JSON.stringify({ t: 'caelestia', scheme: validScheme }));
  assert.deepEqual(caelestia, { t: 'caelestia', scheme: validScheme });

  const caelestiaNull = parseSecondaryFrame(JSON.stringify({ t: 'caelestia', scheme: null }));
  assert.deepEqual(caelestiaNull, { t: 'caelestia', scheme: null });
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
});
