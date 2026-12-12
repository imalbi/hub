// Server-side checks on what the model says, so a reply never claims more than the turn did.
export const claimBlockedText = "Non l'ho fatto. Vuoi che lo faccia?";
export const notCheckedText = 'Non ho controllato: chiedimelo di nuovo.';
export const questionBlockedText = 'Era una domanda: non ho cambiato nulla. Dimmi se vuoi che lo faccia.';

const changeStems = 'aggiunt|creat|segnat|salvat|rimoss|cancellat|spostat|modificat|impostat|collegat';
const claimRe = new RegExp(
  `(?<!\\p{L})(?:ho|hai|ha|abbiamo|l'ho|è stato|è stata|sono stati|sono state)\\s+(?:\\p{L}+\\s+)?(?:${changeStems})[oaie]\\b`,
  'iu',
);
const negatedRe = /(?<!\p{L})non\s+(?:l')?(?:ho|ha|abbiamo|è stato|è stata)(?!\p{L})/iu;

/** True when a plain answer says a change was made (Italian past tense), unless it is negated. */
export function claimsDoneChange(text: string) {
  return claimRe.test(text) && !negatedRe.test(text);
}

const imperatives =
  'aggiungi|segna|crea|metti|imposta|ricordami|cancella|elimina|rimuovi|sposta|modifica|salva|fissa|avvia|accendi|spegni|raccogli|cerca|apri|prenota|programma';
const requestRe = new RegExp(
  `^(?:per favore\\s+|ti prego\\s+)?(?:(?:mi\\s+)?(?:puoi|potresti|riesci a|vuoi)\\b|(?:${imperatives})\\b)`,
  'iu',
);

/** A question ends with "?" and is not a polite request or an imperative. */
export function isQuestion(text: string) {
  const trimmed = text.trim();
  return trimmed.endsWith('?') && !requestRe.test(trimmed);
}

// Stems, so "collooghi" (a real misspelling from the probe) and plurals still match.
const domainRe =
  /\b(?:agenda|calendari|event|appuntament|turni|turno (?:di|del|della)|colloqu|collo\p{L}{2,4}hi|candidatur|annunc|lavor|segnat|not[ae]\b|post-?it|promemoria|studi|mail|posta)/iu;

/** True when the request is about calendar, notes, Lavoro, study or mail, which the assistant can read. */
export function namesReadDomain(text: string) {
  return domainRe.test(text);
}

// Cloud calls carry only the tools of the modules a request names (the provider caps tokens a minute).
const moduleRes: ReadonlyArray<[string, RegExp]> = [
  [
    'calendar',
    /\b(?:agenda|calendari|event|appuntament|turni|turno (?:di|del|della)|domani|dopodomani|oggi|stasera|stamattina|alle\s+\d|ore\s+\d|\d{1,2}[:.]\d{2}|lunedì|martedì|mercoledì|giovedì|venerdì|sabato|domenica)/iu,
  ],
  ['notes', /\b(?:not[ae]\b|post-?it|promemoria|ricordami)/iu],
  ['lavoro', /\b(?:colloqu|collo\p{L}{2,4}hi|candidatur|annunc|lavor)/iu],
  ['study', /\bstudi/iu],
  ['mail', /\b(?:mail|posta)/iu],
];

/** Module names (first segment of an action path) the request is about; empty means no cloud call. */
export function requestedModules(text: string) {
  return new Set(moduleRes.filter(([, re]) => re.test(text)).map(([name]) => name));
}

const refusalRe = /\bnon\s+(?:so|posso|riesco|sono in grado)\b/iu;

/** A plain refusal ("non so farlo") claims nothing about Hub data, so it needs no read. */
export function isRefusal(text: string) {
  return refusalRe.test(text);
}

export const proposalText = 'Ho preparato la proposta. Non è ancora salvata: controlla e tocca Aggiungi.';
