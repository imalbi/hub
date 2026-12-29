import { findUngroundedFacts } from './assistant-grounding.ts';

// Server-side checks on what the model says, so a reply never claims more than the turn did.
export const claimBlockedText = "Non l'ho fatto. Vuoi che lo faccia?";
export const notCheckedText = 'Non ho controllato: chiedimelo di nuovo.';
export const emptyReplyText = 'Ho letto i dati ma la risposta è arrivata vuota: chiedimelo di nuovo.';
export const unclearText = 'Non ho capito cosa devo fare. Me lo riscrivi in un altro modo?';
export const tooManyText = 'Sono troppe cose in una volta sola. Da quali comincio?';
export const questionBlockedText = 'Era una domanda: non ho cambiato nulla. Dimmi se vuoi che lo faccia.';
export const pcOffCloudText = 'PC spento e modello cloud non raggiungibile.';
export const cloudLimitText = 'Limite del modello cloud raggiunto per oggi.';
export const closedModuleText = (label: string) =>
  `Il modulo ${label} è chiuso alla chat, quindi non posso guardarci. Puoi riaprirlo da Privacy, in Impostazioni.`;
export const cloudFailedText = 'Il modello cloud non ha risposto.';

const changeStems = 'aggiunt|creat|segnat|salvat|rimoss|cancellat|spostat|modificat|impostat|collegat';
// Not "hai": "gli impegni che hai segnato" is about the owner, and it hid the answer to "Cosa sai fare?".
const claimRe = new RegExp(
  `(?<!\\p{L})(?:ho|ha|abbiamo|l'ho|è stato|è stata|sono stati|sono state)\\s+(?:\\p{L}+\\s+)?(?:${changeStems})[oaie]\\b`,
  'iu',
);
const negatedRe = /(?<!\p{L})non\s+(?:l')?(?:ho|ha|abbiamo|è stato|è stata)(?!\p{L})/iu;

// The card sentences the server writes itself: with nothing proposed, the model only copied them from the history.
const proposalRe =
  /(?<!\p{L})ho preparato (?:(?:la|una|\d+) )?propost|controlla e tocca|finché non (?:confermi|tocchi)/iu;

/** True when a plain answer says a proposal card is waiting. */
export function claimsProposal(text: string) {
  return proposalRe.test(text);
}

/** True when a plain answer says a change was made (Italian past tense) or prepared, unless it is negated. */
export function claimsDoneChange(text: string) {
  return claimsProposal(text) || (claimRe.test(text) && !negatedRe.test(text));
}

const lookedRe = /(?<!\p{L})ho\s+(?:\p{L}+\s+)?(?:trovato|cercato|controllato|verificato|letto|guardato)(?!\p{L})/iu;

/** True when a plain answer says Hub was searched or read, unless it is negated. */
export function claimsLook(text: string) {
  return lookedRe.test(text) && !negatedRe.test(text);
}

const absenceRe = /(?<!\p{L})non\s+(?:ho (?:informazion|dat|trovat)|trovo|risult|ci sono|c'è|esist)/iu;

/**
 * True when an answer given with no read says it looked, that something is not there, or a date, hour or name the model
 * was never given: all need a look first (an invented interview hour, three companies nobody wrote to).
 */
export function needsRead(text: string, known: string) {
  return claimsLook(text) || absenceRe.test(text) || findUngroundedFacts(text, known).length > 0;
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

// Day and time words name the calendar too: "Che ho domani?" must not be answered without a read.
const calendarRe =
  /\b(?:agenda|calendari|event|appuntament|turni|turno (?:di|del|della)|domani|dopodomani|oggi|stasera|stamattina|alle\s+\d|ore\s+\d|\d{1,2}[:.]\d{2}|lunedì|martedì|mercoledì|giovedì|venerdì|sabato|domenica)/iu;

// Relazioni: people the owner knows, what they said, what he did with them.
const peopleRe =
  /\b(?:contatt[oi]\b|relazion|mi (?:ha|hanno|aveva|avevano) (?:detto|raccontato)|abbiamo fatto|(?:l[oaie]|ci) (?:vedo|vediamo))/iu;

// Both models carry only the tools of the modules a request names (the cloud provider caps tokens a minute).
const moduleRes: ReadonlyArray<[string, RegExp]> = [
  ['calendar', calendarRe],
  ['notes', /\b(?:not[ae]\b|post-?it|promemoria|ricordami)/iu],
  ['lavoro', /\b(?:colloqu|collo\p{L}{2,4}hi|candidatur|annunc|offert|lavor|ricerc|parere|pareri)/iu],
  ['relazioni', peopleRe],
  // "Mi sono svegliato tardi, ho tre ore" is about the study day too, without the word.
  [
    'study',
    /\bstudi|\bsvegliat[oa] tardi|\brif(?:ai|are|acciamo) la giornata|\b(?:ho|abbiamo|rest(?:a|ano)|riman(?:e|gono))\s+(?:(?:solo|ancora|appena|circa|al massimo)\s+)*(?:\d+|un['’]?|una|due|tre|quattro|cinque|sei|mezz['’]?)\s*(?:or[ae]\b|h\b|min)/iu,
  ],
  // A wish about Hub itself: the only tool that changes the app, so it asks for Hub or "vorrei che in ... ci fosse".
  [
    'sviluppo.builds',
    /\bvorrei che (?:hub\b|(?:in|nel|nella|sul|sulla)\s.{0,60}?\b(?:ci foss|comparisse|si vedesse))|^hub\b[,:]?\s+(?:aggiungi|metti|fai|cambia|togli|sposta|vorrei)|\b(?:aggiungi|metti|cambia|togli)\b.*\b(?:a|in) hub\b/iu,
  ],
  ['mail', /\b(?:mail|posta|inviat[eoai]|conferma)/iu],
  // Mail to answer lives in Lavoro's mail check, the reads the owner asks for most.
  ['lavoro.mailCheck', /\b(?:mail|posta)/iu],
  ['system', /\b(?:pc|computer|sistema|schermo|chat|riavvi|sospend)/iu],
];

/** The everyday controls, offered on every order next to the reads; kept lean so a turn stays small. */
export const defaultActions: ReadonlySet<string> = new Set([
  'calendar.add',
  'calendar.addShifts',
  'calendar.update',
  // Without these a cancelled event became an edit, or "non ho uno strumento" (evaluation, 2026-12-27).
  'calendar.remove',
  'calendar.editOccurrence',
  'notes.add',
  'music.play',
  'music.playByName',
  'music.skip',
  'music.stop',
  'music.setVolume',
  'media.playPause',
  'media.next',
  'media.previous',
  'pomodoro.start',
  'pomodoro.startTagged',
  'pomodoro.stop',
  'audio.setOutput',
  'audio.setVolume',
  'audio.stepVolume',
  'audio.toggleMicMute',
  'hue.setPower',
  'hue.setBrightness',
]);

/** Action path prefixes (a module, or a module section) the request is about: all their actions join the default set. */
export function requestedModules(text: string) {
  return new Set(moduleRes.filter(([, re]) => re.test(text)).map(([name]) => name));
}

export function offersPath(prefixes: ReadonlySet<string>, path: string) {
  for (const prefix of prefixes) if (path === prefix || path.startsWith(`${prefix}.`)) return true;
  return false;
}

export const proposalText = 'Ho preparato la proposta. Non è ancora salvata: controlla e tocca Aggiungi.';
/** The shifts card also takes shifts away, so its button says Salva (owner, 2026-12-23). */
export const shiftsProposalText = 'Ho preparato la proposta. Non è ancora salvata: controlla e tocca Salva.';
/** Its button says what it moves ("Sposta 3 blocchi"), so the text names none. */
export const redoProposalText = 'Ecco come cambierebbe la giornata. Niente cambia finché non confermi.';
/** Cards whose button is not Aggiungi. */
export const ownProposalText: Readonly<Record<string, string>> = {
  'calendar.addShifts': shiftsProposalText,
  'study.redoDay': redoProposalText,
  'relazioni.addTies': 'Ecco i legami. Non sono ancora salvati: controlla e tocca Salva.',
  'sviluppo.builds.start': 'Ecco la richiesta. Non parte niente finché non tocchi Comincia.',
};
export const proposalsText = (count: number) =>
  `Ho preparato ${count} proposte. Non sono ancora salvate: controlla e tocca Aggiungi su ognuna.`;
