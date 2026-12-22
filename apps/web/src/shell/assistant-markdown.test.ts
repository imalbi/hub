import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AssistantText } from './assistant-markdown.ts';

function render(text: string): string {
  return renderToStaticMarkup(createElement(AssistantText, { text }));
}

void test('renders **bold** without raw asterisks and keeps unclosed markers literal', () => {
  const html = render('Ecco **uno** e **due * tre**.\nRestano **** e **aperto.');
  assert.match(html, /<strong[^>]*>uno<\/strong>/);
  assert.match(html, /<strong[^>]*>due \* tre<\/strong>/);
  assert.ok(render('Solo **** qui.').includes('Solo **** qui.'));
  assert.ok(render('Solo **aperto qui.').includes('Solo **aperto qui.'));
  assert.ok(html.includes('<br/>'));
});

void test('renders unordered lists starting with - or * including bold inside items', () => {
  const html = render('- Prima **voce**\n* Seconda voce');
  assert.match(html, /<ul[^>]*><li>Prima <strong[^>]*>voce<\/strong><\/li><li>Seconda voce<\/li><\/ul>/);
  assert.ok(!html.includes('**'));
});

void test('renders ordered lists starting with 1. and separates from paragraphs', () => {
  const html = render('Introduzione\n1. Primo passo\n2. Secondo **passo**');
  assert.match(
    html,
    /<p[^>]*>Introduzione<\/p><ol[^>]*><li>Primo passo<\/li><li>Secondo <strong[^>]*>passo<\/strong><\/li><\/ol>/,
  );
});

void test('preserves single line breaks with <br/> and splits paragraphs on blank lines', () => {
  const html = render('Prima riga\r\nSeconda riga\n\nTerza riga');
  assert.match(html, /<p[^>]*>Prima riga<br\/>Seconda riga<\/p><p[^>]*>Terza riga<\/p>/);
});

void test('keeps HTML tags and Markdown/bare links as literal escaped text', () => {
  const html = render(
    'Test <script>alert(1)</script> e <img src=x onerror=alert(1)> con [Hub](https://example.com) e https://example.com',
  );
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<a '));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('[Hub](https://example.com)'));
  assert.ok(html.includes('https://example.com'));
});

void test('a numbered list keeps its first number, also after a blank line between items (plan 257 B)', () => {
  const html = render('1. Uno\n\n2. Due\n\n3. Tre');
  assert.match(html, /<ol[^>]*><li>Uno<\/li><\/ol><ol[^>]* start="2"[^>]*><li>Due<\/li><\/ol><ol[^>]* start="3"[^>]*>/);
  assert.equal(/start="1"/.test(html), false);
  assert.match(render('4. Quattro\n5. Cinque'), /<ol[^>]* start="4"[^>]*><li>Quattro<\/li><li>Cinque<\/li><\/ol>/);
  assert.match(render('0. Zero'), /<ol[^>]* start="0"/);
  assert.equal(render('- Uno\n- Due').includes('start='), false);
});
