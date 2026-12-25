import type { SearchResultRow } from './search.ts';

export type TurnSource = Pick<SearchResultRow, 'module' | 'title' | 'day' | 'href'>;

const MAX_SOURCES = 3;
const MONTHS = 'gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre'.split(
  ' ',
);
// Common words that any reply shares with any long excerpt.
const STOPWORDS = new Set(
  'alla alle allo anche come dalla dalle dello degli della delle dopo hanno nella nelle prima quando quella quello questa questo sono stata stato essere'.split(
    ' ',
  ),
);

const two = (value: string | number) => String(value).padStart(2, '0');
const isDateOrTime = (word: string) => /^\d\d[/:]\d\d$/.test(word);

/** Dates become DD/MM (the year is shared by every row) and times HH:MM, so each counts as one word. */
function words(text: string): Set<string> {
  const plain = text
    .normalize('NFD')
    .replaceAll(/\p{M}/gu, '')
    .toLowerCase()
    .replaceAll(/\b\d{4}-(\d\d)-(\d\d)\b/g, ' $2/$1 ')
    .replaceAll(
      /\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g,
      (_, day: string, month: string) => ` ${two(day)}/${two(month)} `,
    )
    .replaceAll(
      new RegExp(`\\b(\\d{1,2})°?\\s+(${MONTHS.join('|')})(?:\\s+\\d{4})?\\b`, 'g'),
      (_, day: string, month: string) => ` ${two(day)}/${two(MONTHS.indexOf(month) + 1)} `,
    )
    .replaceAll(/\b(\d{1,2})[:.](\d{2})\b/g, (_, hour: string, minute: string) => ` ${two(hour)}:${minute} `)
    .replaceAll(
      /\b(alle|ore|dalle) (\d{1,2})(?![\d:/])/g,
      (_, lead: string, hour: string) => `${lead} ${two(hour)}:00 `,
    );
  const found = plain.match(/\d\d[/:]\d\d|[\p{L}\p{N}]+/gu) ?? [];
  return new Set(found.filter((word) => /\d/.test(word) || (word.length >= 4 && !STOPWORDS.has(word))));
}

/** The rows a reply was built on, chosen by shared words: never by the model. */
export function pickSources(
  reply: string,
  question: string,
  rows: readonly Omit<SearchResultRow, 'id'>[],
): TurnSource[] {
  const asked = words(question);
  const said = [...words(reply)].filter((word) => !asked.has(word));
  const scored = rows.flatMap((row) => {
    const own = words(`${row.title} ${row.excerpt} ${row.day ?? ''}`);
    const shared = said.filter((word) => own.has(word));
    return shared.length >= 2 || shared.some(isDateOrTime) ? [{ row, score: shared.length }] : [];
  });
  const picked = new Map<string, TurnSource>();
  for (const { row } of scored.toSorted((a, b) => b.score - a.score)) {
    const { module, title, day, href } = row;
    // Every note opens the same page, so the address alone does not name a record.
    const key = `${href} ${title}`;
    if (!picked.has(key)) picked.set(key, { module, title, day, href });
  }
  return [...picked.values()].slice(0, MAX_SOURCES);
}
