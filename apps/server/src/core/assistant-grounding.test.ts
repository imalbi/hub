import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findUngroundedFacts } from './assistant-grounding.ts';

void describe('findUngroundedFacts', () => {
  void it('returns empty when answer facts are present in data', () => {
    const data = [
      'Oggi e martedi 2026-12-15.',
      'Impegni oggi (2026-12-15):',
      '- 2026-12-15 09:00 Esame Analisi',
      'Post-it aperti:',
      '- Comprare il latte (id 12)',
    ].join('\n');

    const answer = 'Oggi 15 dicembre hai Esame Analisi alle 09:00 e un post-it: Comprare il latte.';
    assert.deepEqual(findUngroundedFacts(answer, data), []);
  });

  void it('flags hallucinated events, subjects, dates, and times from turn 96 style replies', () => {
    const data = [
      'Oggi e martedi 2026-12-15.',
      'Impegni oggi (2026-12-15): nessuna voce trovata.',
      'Post-it aperti: nessuna voce trovata.',
    ].join('\n');

    const answer = 'Domani 16 dicembre alle 14:30 hai Colloquio Vetrix e alle 17:00 lezione di Algebra.';
    const ungrounded = findUngroundedFacts(answer, data);

    assert.ok(ungrounded.some((item) => item.includes('16 dicembre')));
    assert.ok(ungrounded.some((item) => item.includes('14:30')));
    assert.ok(ungrounded.some((item) => item.includes('17:00')));
    assert.ok(ungrounded.some((item) => item.includes('Colloquio Vetrix')));
    assert.ok(ungrounded.some((item) => item.includes('Algebra')));
  });

  void it('matches Italian written date against ISO date and normalized time without leading zero', () => {
    const data = 'Eventi: 2026-12-05 9:00 Visita Medica';
    const answer = 'Il 5 dicembre hai Visita Medica alle 09:00.';
    assert.deepEqual(findUngroundedFacts(answer, data), []);
  });

  void it('ignores common Italian sentence starters and weekdays', () => {
    const data = 'Oggi 2026-12-15 nessun impegno.';
    const answer = 'Ciao, oggi martedi non hai nessun impegno in calendario.';
    assert.deepEqual(findUngroundedFacts(answer, data), []);
  });

  void it('matches spoken hour forms against HH:MM in data', () => {
    const data = '2026-12-15 18:00 Palestra';
    assert.deepEqual(findUngroundedFacts('Alle 18 hai Palestra.', data), []);
    const missing = findUngroundedFacts('Alle 20 hai Palestra.', data);
    assert.ok(missing.some((item) => item.includes('20')));
  });
  void it('does not flag a capitalised word that only opens a sentence, or an elided article', () => {
    const data = 'Oggi e martedi 2026-12-15. Impegni oggi: nessuna voce trovata.';
    const answer =
      "Dimmi quale. L'unico impegno e libero. Qui non c'e altro. Sull'agenda niente. D'autobank non lo trovo.";
    assert.deepEqual(findUngroundedFacts(answer, data), []);
  });

  void it('still flags a capitalised name in the middle of a sentence', () => {
    const data = 'Oggi e martedi 2026-12-15. Impegni oggi: nessuna voce trovata.';
    assert.deepEqual(findUngroundedFacts('Hai lezione di Algebra.', data), ['entity:Algebra']);
  });
});
