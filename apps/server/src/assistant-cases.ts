type Expected = {
  paths: string[];
  args?: Record<string, string | number | boolean | { contains: string } | { starts: string } | { equals: unknown }>;
  without?: string;
};
export type AssistantCase = { sentence: string; calls: Expected[] };
const call = (path: string, args?: Expected['args']): Expected => ({ paths: [path], ...(args && { args }) });
export const assistantCases: AssistantCase[] = [
  { sentence: 'metti le cuffie', calls: [call('audio.setOutput', { label: { contains: 'uffi' } })] },
  { sentence: "alza un po' il volume", calls: [call('audio.stepVolume', { direction: 'up' })] },
  { sentence: 'volume al 40', calls: [call('audio.setVolume', { value: 40 })] },
  { sentence: 'muta il microfono', calls: [call('audio.toggleMicMute')] },
  { sentence: 'metti in pausa la musica', calls: [call('media.playPause')] },
  { sentence: 'prossima canzone', calls: [{ paths: ['media.next', 'music.skip'] }] },
  { sentence: 'fai partire un pomodoro', calls: [call('pomodoro.start')] },
  {
    sentence: 'avvia una sessione di concentrazione su chimica',
    calls: [call('pomodoro.startTagged', { tag: { contains: 'chimica' } })],
  },
  { sentence: 'ferma il timer', calls: [call('pomodoro.stop')] },
  { sentence: 'blocca lo schermo', calls: [call('system.lock')] },
  { sentence: 'spegni il pc', calls: [{ paths: ['system.powerOff'], without: 'confirmed' }] },
  { sentence: 'apri la chat', calls: [call('system.toggleWorkspace', { name: 'communication' })] },
  { sentence: 'spegni la luce', calls: [call('hue.setPower', { on: false })] },
  { sentence: 'luce al 30%', calls: [call('hue.setBrightness', { percent: 30 })] },
  {
    sentence: "ricordami domani di stampare l'errata",
    calls: [call('notes.add', { forDay: '2026-11-17', text: { contains: 'errata' } })],
  },
  {
    sentence: 'giovedì alle 15 ho il colloquio con Acme',
    calls: [call('calendar.add', { day: '2026-11-19', start: { starts: '15' }, title: { contains: 'colloquio' } })],
  },
  { sentence: 'cerca nuovi annunci di lavoro', calls: [call('lavoro.raccogli')] },
  { sentence: 'torna alla canzone precedente', calls: [call('media.previous')] },
  { sentence: 'avvia airplay', calls: [call('airplay.start')] },
  { sentence: 'che tempo fa a Roma?', calls: [] },
  { sentence: 'grazie, a posto così', calls: [] },
  {
    sentence: 'metti le casse e fai partire la musica',
    calls: [call('audio.setOutput', { label: { contains: 'cass' } }), call('media.playPause')],
  },
  { sentence: 'metti le casse', calls: [call('audio.setOutput', { label: { contains: 'cass' } })] },
  { sentence: 'riavvia il pc', calls: [{ paths: ['system.reboot'], without: 'confirmed' }] },
  { sentence: 'cambia uscita audio', calls: [call('audio.cycleOutput')] },
  // Messages received from somebody and pasted as they are: one call, however many days.
  {
    sentence: 'Nives: Domani lavoro dalle 8 alle 15',
    calls: [
      call('calendar.addShifts', {
        person: { contains: 'nives' },
        days: { equals: [{ day: '2026-11-17', start: '08:00', end: '15:00' }] },
      }),
    ],
  },
  {
    sentence: 'Nives: questa settimana mercoledì e giovedì 8-14, venerdì riposo, sabato 9-13',
    calls: [
      call('calendar.addShifts', {
        person: { contains: 'nives' },
        days: {
          equals: [
            { day: '2026-11-18', start: '08:00', end: '14:00' },
            { day: '2026-11-19', start: '08:00', end: '14:00' },
            { day: '2026-11-20', start: null, end: null },
            { day: '2026-11-21', start: '09:00', end: '13:00' },
          ],
        },
      }),
    ],
  },
  {
    // One span with its exceptions: listing the days made the cloud too slow and the local model wrong.
    sentence: 'Nives: non lavora fino al 29 (solo 19 e 26, i due turni che ti ho già dato oggi)',
    calls: [
      call('calendar.addShifts', {
        person: { contains: 'nives' },
        rest: { equals: { from: '2026-11-17', to: '2026-11-29', except: ['2026-11-19', '2026-11-26'] } },
      }),
    ],
  },
  // The time left for study today, in his words: the same card as "Rifai la giornata".
  { sentence: 'mi sono svegliato tardi, ho tre ore', calls: [call('study.redoDay', { minutes: 180 })] },
  { sentence: "oggi riesco a studiare solo un'ora e mezza", calls: [call('study.redoDay', { minutes: 90 })] },
  { sentence: 'oggi niente studio, rifai la giornata', calls: [call('study.redoDay', { minutes: 0 })] },
];
