import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assistantPrompt, specialistAssistantPrompt } from './assistant-prompt.ts';

void test('provides the next seven local dates, including month boundaries', () => {
  const prompt = assistantPrompt(new Date(2026, 10, 16, 12));
  assert.match(prompt, /giovedì = 2026-11-19/);
  assert.equal(prompt.split('\n').filter((line) => line.includes(' = ')).length, 7);
  assert.match(assistantPrompt(new Date(2026, 10, 30, 12)), /martedì = 2026-12-01/);
  assert.match(
    prompt,
    /rispondi brevemente in italiano in testo semplice senza Markdown, senza mai dire di aver eseguito un'azione/,
  );
  assert.match(prompt, /non riusare mai risultati di turni precedenti/);
  assert.match(prompt, /Usa gli strumenti solo quando servono/);
  assert.doesNotMatch(prompt, /hub_answer/);
  assert.match(prompt, /Non nominare mai gli strumenti né i loro nomi tecnici/);
  assert.match(
    prompt,
    /Per le azioni che richiedono conferma \(spegnere, riavviare, sospendere, rimuovere\) chiama direttamente lo strumento: è Hub a chiedere conferma all'utente\./,
  );
  assert.doesNotMatch(prompt, /Non impostare mai il campo confirmed/);
  assert.match(prompt, /SEGUITO:/);

  const withSummary = assistantPrompt(new Date(2026, 10, 16, 12), 'Calendario: nessun impegno.');
  assert.match(withSummary, /Dati attuali di Hub:\nCalendario: nessun impegno\./);

  const specialist = specialistAssistantPrompt(new Date(2026, 10, 16, 12), 'Sei lo specialista.');
  assert.match(
    specialist,
    /Per le azioni che richiedono conferma \(spegnere, riavviare, sospendere, rimuovere\) chiama direttamente lo strumento: è Hub a chiedere conferma all'utente\./,
  );
  assert.doesNotMatch(specialist, /Non impostare mai il campo confirmed/);
});
