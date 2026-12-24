export type DemoSeriesInput = {
  title: string;
  kind: 'event' | 'shift';
  person: string | null;
  days: { weekday: number; start: string | null; end: string | null }[];
  fromDay: string;
  untilDay: string | null;
};

export type DemoEventInput = {
  title: string;
  day: string;
  start?: string | null;
  end?: string | null;
  kind?: 'event' | 'shift';
  person?: string | null;
  place?: string | null;
  with?: string[];
};

export type DemoNoteInput = {
  text: string;
  forDay?: string;
};

export type DemoSeed = {
  series: DemoSeriesInput[];
  events: DemoEventInput[];
  notes: DemoNoteInput[];
};

function formatLocalDay(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function addDays(day: string, offset: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

/** Builds a two-week invented Italian demo dataset relative to `today` (`YYYY-MM-DD`). */
export function buildDemoSeed(today: string): DemoSeed {
  const d = (offset: number) => addDays(today, offset);
  return {
    series: [
      {
        title: 'Palestra',
        kind: 'event',
        person: null,
        fromDay: today,
        untilDay: null,
        days: [
          { weekday: 1, start: '07:30', end: '08:30' },
          { weekday: 3, start: '07:30', end: '08:30' },
          { weekday: 5, start: '07:30', end: '08:30' },
        ],
      },
    ],
    events: [
      {
        title: 'Turno mattina',
        day: d(0),
        start: '08:00',
        end: '14:00',
        kind: 'shift',
        person: 'Beatrice',
      },
      {
        title: 'Allineamento progetto',
        day: d(0),
        start: '09:30',
        end: '10:30',
        place: 'Studio',
      },
      {
        title: 'Revisione bozza sito',
        day: d(0),
        start: '14:30',
        end: '15:30',
      },
      {
        title: 'Visita dentista',
        day: d(1),
        start: '11:00',
        end: '12:00',
        place: 'Via Roma 12',
      },
      {
        title: 'Chiamata fornitore',
        day: d(1),
        start: '11:30',
        end: '12:30',
      },
      {
        title: 'Pranzo con Lorenzo',
        day: d(2),
        start: '13:00',
        end: '14:15',
        place: 'Trattoria del Ponte',
        with: ['Lorenzo'],
      },
      {
        title: 'Spesa settimanale',
        day: d(3),
        start: '17:30',
        end: '18:30',
      },
      {
        title: 'Compleanno Sofia',
        day: d(5),
      },
      {
        title: 'Controllo auto',
        day: d(7),
        start: '09:00',
        end: '10:30',
        place: 'Officina Nord',
      },
      {
        title: 'Aperitivo team',
        day: d(9),
        start: '18:30',
        end: '20:00',
        place: 'Piazza Verdi',
        with: ['Lorenzo', 'Matteo'],
      },
      {
        title: 'Riunione trimestrale',
        day: d(11),
        start: '10:00',
        end: '11:30',
        place: 'Sala B',
      },
      {
        title: 'Cena di famiglia',
        day: d(13),
        start: '20:00',
        end: '22:00',
        with: ['Beatrice'],
      },
    ],
    notes: [
      { text: 'Comprare il caffè e la carta da forno', forDay: d(0) },
      { text: 'Mandare i file aggiornati prima di mezzogiorno', forDay: d(0) },
      { text: 'Ritirare gli occhiali in centro', forDay: d(1) },
      { text: "Confermare l'orario della cena con Beatrice", forDay: d(3) },
    ],
  };
}

async function postAction(
  baseUrl: string,
  action: 'calendar.addSeries' | 'calendar.add' | 'notes.add',
  payload: object,
  fetchImpl: typeof fetch,
): Promise<void> {
  const response = await fetchImpl(`${baseUrl}/trpc/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`Demo seed failed for ${action}: HTTP ${response.status}`);
  }
}

/** Sends the demo seed through Hub's public registry actions over HTTP. */
export async function seedDemo(
  baseUrl: string,
  options: { today?: string; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const seed = buildDemoSeed(options.today ?? formatLocalDay(new Date()));
  for (const series of seed.series) await postAction(baseUrl, 'calendar.addSeries', series, fetchImpl);
  for (const event of seed.events) await postAction(baseUrl, 'calendar.add', event, fetchImpl);
  for (const note of seed.notes) await postAction(baseUrl, 'notes.add', note, fetchImpl);
}
