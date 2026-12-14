import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFollowUpStreamFilter, extractFollowUp, FOLLOW_UP_MAX_CHARS } from './assistant-followup.ts';

void test('extracts valid trailing SEGUITO line and strips it from shown text', () => {
  const result = extractFollowUp('Vuoi che ti prepari le domande probabili?\nSEGUITO: Sì, preparamele');
  assert.deepEqual(result, {
    text: 'Vuoi che ti prepari le domande probabili?',
    followUp: 'Sì, preparamele',
  });
});

void test('returns unchanged text when SEGUITO is absent', () => {
  const raw = 'Oggi hai un appuntamento alle 15:00.';
  assert.deepEqual(extractFollowUp(raw), { text: raw });
});

void test('accepts exactly 60 characters and drops 61 characters silently', () => {
  const exact60 = 'a'.repeat(FOLLOW_UP_MAX_CHARS);
  assert.deepEqual(extractFollowUp(`Vuoi continuare?\nSEGUITO: ${exact60}`), {
    text: 'Vuoi continuare?',
    followUp: exact60,
  });

  const over61 = 'a'.repeat(FOLLOW_UP_MAX_CHARS + 1);
  assert.deepEqual(extractFollowUp(`Vuoi continuare?\nSEGUITO: ${over61}`), {
    text: 'Vuoi continuare?',
  });
});

void test('drops empty, multi-line, markup, URL, and bodyless SEGUITO lines', () => {
  assert.deepEqual(extractFollowUp('Vuoi?\nSEGUITO:   '), { text: 'Vuoi?' });
  assert.deepEqual(extractFollowUp('Vuoi?\nSEGUITO: Sì\nAltra riga'), { text: 'Vuoi?' });
  assert.deepEqual(extractFollowUp('Vuoi?\nSEGUITO: **Sì**'), { text: 'Vuoi?' });
  assert.deepEqual(extractFollowUp('Vuoi?\nSEGUITO: _forse_'), { text: 'Vuoi?' });
  assert.deepEqual(extractFollowUp('Vuoi?\nSEGUITO: `comando`'), { text: 'Vuoi?' });
  assert.deepEqual(extractFollowUp('Vuoi?\nSEGUITO: [Apri](https://example.com)'), { text: 'Vuoi?' });
  assert.deepEqual(extractFollowUp('Vuoi?\nSEGUITO: <b>Sì</b>'), { text: 'Vuoi?' });
  assert.deepEqual(extractFollowUp('Vuoi?\nSEGUITO: Apri https://example.com'), { text: 'Vuoi?' });
  assert.deepEqual(extractFollowUp('SEGUITO: Sì, grazie'), { text: '' });
});

void test('stream filter emits normal chunks immediately and suppresses split SEGUITO suffix', () => {
  const emitted: string[] = [];
  const filter = createFollowUpStreamFilter((chunk) => emitted.push(chunk));

  for (const chunk of ['Vuoi?', '\n\n', 'SEG', 'UITO: Sì, preparamele']) {
    filter.push(chunk);
  }
  filter.flush();
  assert.equal(emitted.join(''), 'Vuoi?');

  const emittedLines: string[] = [];
  const lineFilter = createFollowUpStreamFilter((chunk) => emittedLines.push(chunk));
  for (const chunk of ['Prima\nSE', 'conda']) {
    lineFilter.push(chunk);
  }
  lineFilter.flush();
  assert.equal(emittedLines.join(''), 'Prima\nSEconda');
});
