import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimsDoneChange, isQuestion, namesReadDomain, requestedModules } from './assistant-guard.ts';

void test('claimsDoneChange catches past-tense claims of a change and spares refusals', () => {
  // 2026-12-11 turn 63
  assert.equal(claimsDoneChange('Ho aggiunto il colloquio nel calendario.'), true);
  assert.equal(claimsDoneChange("L'evento è stato creato per domani."), true);
  assert.equal(claimsDoneChange('Ho segnato il dentista giovedì alle 15.'), true);
  assert.equal(claimsDoneChange('Non ho aggiunto nulla.'), false);
  assert.equal(claimsDoneChange('Non so farlo.'), false);
  assert.equal(claimsDoneChange('Posso leggerti gli impegni che hai segnato.'), false);
  assert.equal(claimsDoneChange('Lunedì 14 dicembre hai un turno dalle 9:00 alle 13:30 con Elsa.'), false);
});

void test('isQuestion needs a question mark and no imperative or polite request', () => {
  assert.equal(isQuestion('Ci sono annunci nuovi che valgono la pena?'), true);
  assert.equal(isQuestion('Hai segnato il dentista giovedì?'), true);
  assert.equal(isQuestion('Aggiungi il colloquio con Vetrix domani?'), false);
  assert.equal(isQuestion('Puoi aggiungere il colloquio al calendario?'), false);
  assert.equal(isQuestion('Aggiungi il colloquio con Vetrix'), false);
});

void test('namesReadDomain matches the modules the reads cover, misspellings included', () => {
  assert.equal(namesReadDomain('E il colloquio con Vetrix a che ora è?'), true);
  assert.equal(namesReadDomain('Ho candidature in attesa di risposta?'), true);
  assert.equal(namesReadDomain('Quanti collooghi ho fatto a novembre?'), true);
  assert.equal(namesReadDomain('Che ho in agenda lunedì?'), true);
  assert.equal(namesReadDomain('Cosa devo studiare oggi?'), true);
  // Owner, 2026-12-14: "Che ho domani?" got an invented interview and revision with no calendar read.
  assert.equal(namesReadDomain('Che ho domani?'), true);
  assert.equal(namesReadDomain('E dopodomani?'), true);
  assert.equal(namesReadDomain('Cosa faccio venerdì?'), true);
  assert.equal(namesReadDomain('Sono libero alle 15?'), true);
  assert.equal(namesReadDomain('Test'), false);
  assert.equal(namesReadDomain('Metti il volume al massimo'), false);
});

void test('requestedModules sends the time left today to study, and leaves other hours alone', () => {
  for (const text of [
    'mi sono svegliato tardi, ho tre ore',
    'oggi ho solo due ore',
    "mi resta un'ora",
    'ho ancora 90 minuti',
    'rifai la giornata',
  ])
    assert.equal(requestedModules(text).has('study'), true, text);
  for (const text of ['metti un timer di due ore', 'domani alle 15 ho il dentista', 'ho trenta annunci da leggere'])
    assert.equal(requestedModules(text).has('study'), false, text);
});

void test('requestedModules offers a build for a wish about Hub itself, and for nothing else', () => {
  for (const text of [
    'Vorrei che in Oggi ci fosse anche il meteo di domani',
    'vorrei che Hub mi mostrasse i turni',
    'Hub, aggiungi un tasto per le pause',
    'aggiungi a Hub un conto alla rovescia',
  ])
    assert.equal(requestedModules(text).has('sviluppo.builds'), true, text);
  for (const text of ['aggiungi il dentista domani alle 15', 'vorrei che domani piovesse', 'come funziona Hub?'])
    assert.equal(requestedModules(text).has('sviluppo.builds'), false, text);
});
