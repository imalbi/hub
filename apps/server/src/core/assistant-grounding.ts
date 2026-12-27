const ITALIAN_MONTHS: Record<string, string> = {
  gennaio: '01',
  febbraio: '02',
  marzo: '03',
  aprile: '04',
  maggio: '05',
  giugno: '06',
  luglio: '07',
  agosto: '08',
  settembre: '09',
  ottobre: '10',
  novembre: '11',
  dicembre: '12',
};

const CAPITALIZED_STOPLIST = new Set([
  'oggi',
  'domani',
  'dopodomani',
  'ieri',
  'ciao',
  'certo',
  'ecco',
  'nessun',
  'nessuna',
  'nessuno',
  'non',
  'hai',
  'al',
  'all',
  'alle',
  'dal',
  'dalla',
  'dalle',
  'del',
  'della',
  'delle',
  'nel',
  'nella',
  'nelle',
  'sul',
  'sulla',
  'sulle',
  'per',
  'con',
  'tra',
  'fra',
  'cosa',
  'che',
  'chi',
  'come',
  'quando',
  'dove',
  'vuoi',
  'puoi',
  'posso',
  'devo',
  'sono',
  'sei',
  'questo',
  'questa',
  'questi',
  'queste',
  'tutti',
  'tutte',
  'tutto',
  'anche',
  'solo',
  'sia',
  'oppure',
  'quindi',
  'inoltre',
  'infatti',
  'tuttavia',
  'altrimenti',
  'hub',
  'brief',
  'note',
  'calendario',
  'impegni',
  'turni',
  'stato',
  'settimana',
  'giornata',
  'mattina',
  'pomeriggio',
  'sera',
  'notte',
  'niente',
  'nulla',
  'assolutamente',
  'perfetto',
  'bene',
  'lunedi',
  'martedi',
  'mercoledi',
  'giovedi',
  'venerdi',
  'sabato',
  'domenica',
  'lunedì',
  'martedì',
  'mercoledì',
  'giovedì',
  'venerdì',
  'gennaio',
  'febbraio',
  'marzo',
  'aprile',
  'maggio',
  'giugno',
  'luglio',
  'agosto',
  'settembre',
  'ottobre',
  'novembre',
  'dicembre',
  'al momento',
  'al momento non',
  'in calendario',
]);

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function pad2(num: string): string {
  return num.padStart(2, '0');
}

function hasMonthDayInData(day: string, month: string, normalizedData: string): boolean {
  const dd = pad2(day);
  const mm = pad2(month);
  if (normalizedData.includes(`-${mm}-${dd}`)) return true;
  if (normalizedData.includes(`${dd}/${mm}`)) return true;
  if (normalizedData.includes(`${Number(day)}/${Number(month)}`)) return true;
  const monthName = Object.keys(ITALIAN_MONTHS).find((key) => ITALIAN_MONTHS[key] === mm);
  return monthName ? normalizedData.includes(`${Number(day)} ${monthName}`) : false;
}

function hasTimeInData(hour: string, minute: string, normalizedData: string): boolean {
  const hNum = String(Number(hour));
  const hh = pad2(hNum);
  const mm = pad2(minute);
  return (
    normalizedData.includes(`${hh}:${mm}`) ||
    normalizedData.includes(`${hNum}:${mm}`) ||
    (mm === '00' && normalizedData.includes(`ore ${hNum}`))
  );
}

/** Checks an assistant reply against grounded prompt/tool text for fabricated dates, times, or proper names. */
export function findUngroundedFacts(answer: string, data: string): string[] {
  const normalizedData = normalizeText(data);
  const flagged = new Set<string>();

  for (const match of answer.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const raw = match[0];
    if (!hasMonthDayInData(match[3], match[2], normalizedData)) {
      flagged.add(`date:${raw}`);
    }
  }

  for (const match of answer.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
    const raw = match[0];
    if (!hasMonthDayInData(match[1], match[2], normalizedData)) {
      flagged.add(`date:${raw}`);
    }
  }

  for (const match of answer.matchAll(
    /\b(\d{1,2})\s+(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\b/gi,
  )) {
    const raw = match[0];
    const month = ITALIAN_MONTHS[match[2].toLowerCase()];
    if (month && !hasMonthDayInData(match[1], month, normalizedData)) {
      flagged.add(`date:${raw}`);
    }
  }

  for (const match of answer.matchAll(/\b(\d{1,2}):(\d{2})\b/g)) {
    const raw = match[0];
    if (!hasTimeInData(match[1], match[2], normalizedData)) {
      flagged.add(`time:${raw}`);
    }
  }

  for (const match of answer.matchAll(/\b(?:alle|ore)\s+(\d{1,2})\b(?!\s*:)/gi)) {
    const hour = match[1];
    if (!hasTimeInData(hour, '00', normalizedData)) {
      flagged.add(`time:${match[0]}`);
    }
  }

  const connector = '(?:di|del|della|dei|da|con|per)';
  const capWord = "[A-ZÀÈÉÌÒÙ][a-zàèéìòùA-Z0-9'-]{2,}";
  const spanPattern = new RegExp(`\\b${capWord}(?:\\s+(?:${connector}\\s+)?${capWord})*\\b`, 'g');
  for (const match of answer.matchAll(spanPattern)) {
    const span = match[0].trim();
    // shortcut: a lone capitalised word opening a sentence is not told apart from a name; revisit if replays miss invented names there
    const opensSentence = /(?:^|[.!?:\n]\s*)$/.test(answer.slice(0, match.index));
    if (opensSentence && !/\s/.test(span)) continue;
    const words = span
      .split(/\s+/)
      .map((word) => word.replace(/^[a-zà-ù]{1,5}'/i, ''))
      .filter((word) => /^[A-ZÀÈÉÌÒÙ]/.test(word))
      .filter((word) => !/^(di|del|della|dei|da|con|per)$/i.test(word))
      .filter((word) => !CAPITALIZED_STOPLIST.has(word.toLowerCase()));
    if (words.length === 0) continue;
    const entity = words.join(' ');
    if (entity.length < 3) continue;
    if (!normalizedData.includes(entity.toLowerCase())) {
      flagged.add(`entity:${entity}`);
    }
  }

  return [...flagged];
}
