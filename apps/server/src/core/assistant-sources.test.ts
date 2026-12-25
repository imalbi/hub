import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickSources } from './assistant-sources.ts';

const row = (title: string, extra: Partial<{ excerpt: string; day: string; href: string }> = {}) => ({
  module: 'calendar',
  title,
  excerpt: '',
  day: null,
  href: `/desk/calendar?q=${title}`,
  ...extra,
});

void test('a dentist appointment is found by its date, however it is written', () => {
  const appointment = row('Dentista', { day: '2026-11-08', href: '/desk/calendar?day=2026-11-08' });
  for (const reply of ["Il dentista è l'8 novembre.", 'Il dentista: 08/11/2026.', 'Il dentista è il 2026-11-08.']) {
    assert.deepEqual(
      pickSources(reply, 'quando ho il dentista?', [row('Dentista', { day: '2026-03-02' }), appointment]),
      [{ module: 'calendar', title: 'Dentista', day: '2026-11-08', href: '/desk/calendar?day=2026-11-08' }],
    );
  }
});

void test('one row among ten generic ones matters', () => {
  const rows = Array.from({ length: 10 }, (_, index) => row(`Revisione ${index}`, { excerpt: 'della officina' }));
  rows.push(row('Revisione Panda', { excerpt: 'officina Bertoli' }));
  assert.deepEqual(
    pickSources('La revisione della Panda è da Bertoli.', 'quando faccio la revisione?', rows).map((r) => r.title),
    ['Revisione Panda'],
  );
});

void test('an answer that found nothing shares nothing with the rows', () => {
  const rows = [row('Dentista Ferri', { day: '2026-11-08', excerpt: 'controllo annuale' })];
  assert.deepEqual(pickSources('Non ho trovato nulla.', 'quando ho il dentista?', rows), []);
});

void test('rows of the question words alone do not count', () => {
  assert.deepEqual(pickSources('Il dentista non risulta.', 'quando ho il dentista?', [row('Dentista')]), []);
});

void test('a time alone keeps a row, at most three, most shared first, each record once', () => {
  const rows = [
    row('Uno', { excerpt: 'ore 15:30', href: '/desk/a' }),
    row('Gita Faro Bertoli', { excerpt: 'alle 15.30', href: '/desk/b' }),
    row('Gita Faro Bertoli', { href: '/desk/b' }),
    row('Tre', { excerpt: '15:30', href: '/desk/c' }),
    row('Quattro', { excerpt: '15:30', href: '/desk/d' }),
  ];
  assert.deepEqual(
    pickSources('La gita al faro con Bertoli parte alle 15:30.', 'quando parto?', rows).map((r) => r.href),
    ['/desk/b', '/desk/a', '/desk/c'],
  );
});

void test('accents and case do not matter', () => {
  const rows = [row('CAFFÈ Perché')];
  assert.equal(pickSources('Il caffe perche no.', 'dove andiamo?', rows).length, 1);
});

void test('two notes on the same page stay two rows', () => {
  const rows = [row('Comprare vernice bianca', { href: '/desk' }), row('Comprare pennelli larghi', { href: '/desk' })];
  assert.equal(pickSources('Vernice bianca e pennelli larghi.', 'cosa devo comprare?', rows).length, 2);
});
