import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { WebSocket as NodeWebSocket } from 'node:http';
import { flushCompileCache } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { eq } from 'drizzle-orm';
import type { IsLoopback } from '../core/auth.ts';
import { z } from 'zod';
import { configSchema, emptyConfig, type Config } from '../core/config.ts';
import { localModelsUrl, localUrl } from '../core/llm-http.ts';
import { writeNodeTokenFile } from '../core/node-token-file.ts';
import type { NodeHub } from '../core/node-hub.ts';
import type { createScheduler } from '../core/scheduler.ts';
import { ownerProcedure, protectedProcedure, router } from '../core/trpc.ts';
import type { Db } from '../db/index.ts';
import { jobSchedules } from '../db/schema.ts';
import { createFakeDesktop, fakeMonitors, fakeStreamSpawn } from './fake-desktop.ts';
import type { createJobRunner } from '../core/jobs.ts';
import type { Inbox } from '../core/inbox.ts';
import type { RegisteredSpecialist } from '../core/module.ts';
import { buildServer } from '../server.ts';
import type { Run } from '../core/exec.ts';
import { createFakeExtraction } from './fake-extraction.ts';
import { createFakeCatalog } from './fake-catalog.ts';
import { createFakeVoice } from './fake-voice.ts';
import { createFakeStorage, publishFakeStorage } from './fake-storage.ts';

// Fixtures live in the run's own folder (`apps/e2e/tests/hosts.ts` makes one per run), so two runs never share a file.
const runDir = process.env.HUB_E2E_TMP ?? mkdtempSync(join(tmpdir(), 'hub-e2e-'));
// Set by `supervisor.ts`: this process only prepares itself, in this folder, and takes over when told to. Until then it
// writes nothing outside it, because the server now answering uses the run's shared files.
const preparedStorage = process.env.HUB_E2E_STORAGE;
if (preparedStorage) {
  // A supervisor killed outright leaves nobody to stop this process.
  process.once('disconnect', () => process.exit());
  if (!process.connected) process.exit();
}
const storageDir = preparedStorage ?? createFakeStorage(runDir);
const webPort = process.env.HUB_E2E_WEB_PORT ?? '5190';
const serverPort = process.env.HUB_PORT ?? '4190';
const defaultDist = fileURLToPath(new URL('../../../web/dist', import.meta.url));
const candidateWebRoot = process.env.HUB_E2E_DIST ?? defaultDist;
const webRoot = existsSync(join(candidateWebRoot, 'index.html')) ? candidateWebRoot : undefined;

// A copy of the fixture scheme, so e2e can rewrite it to check that the Caelestia theme follows live.
// `apps/e2e/tests/themes.ts` writes the same path.
const caelestiaScheme = join(runDir, 'hub-e2e-caelestia-scheme.json');
// A powerstat directory with fixed readings: the status is dated far ahead so it never goes stale, and today has an
// hour of samples at 150 W from 08:00 (0.15 kWh), so screenshots read the same whenever the suite runs.
const powerstatDir = join(runDir, 'hub-e2e-powerstat');

/** The files specs reach by a fixed path: written only by the server that is about to answer. */
function publishFixtures() {
  publishFakeStorage(runDir, storageDir);
  copyFileSync(new URL('../modules/theme/fixtures/scheme.json', import.meta.url), caelestiaScheme);
  mkdirSync(powerstatDir, { recursive: true });
  writeFileSync(join(powerstatDir, 'status.json'), JSON.stringify({ ts: 4_102_444_800, total_w: 212.4 }));
  writeSamples();
}

/** Today's samples, written again at each local midnight so a run that crosses it still has them. */
function writeSamples() {
  const today = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const samples = Array.from(
    { length: 61 },
    (_, minute) => `${day}T${pad(8 + Math.floor(minute / 60))}:${pad(minute % 60)}:00,150.0`,
  );
  writeFileSync(join(powerstatDir, 'samples.csv'), ['iso,total_w', ...samples].join('\n'));
  const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  setTimeout(writeSamples, midnight.getTime() - today.getTime()).unref();
}

// Labels match the generic descriptions in the pw-dump fixture. The e2e Vite (see apps/e2e) is not a dev origin
// of the real server, so its origins (the run's Vite port) go on the allowlist or every WebSocket upgrade is refused.
const extraMonitor = Object.entries(fakeMonitors()).find(([, disabled]) => disabled)?.[0];
if (!extraMonitor) throw new Error('Missing disabled monitor fixture');

const initialRole =
  process.env.HUB_E2E_NODE === '1' || process.env.HUB_E2E_ROLE === 'primary' ? 'primary' : 'standalone';

const config: Config = {
  ...emptyConfig,
  web: { apiKey: 'fake' },
  pomodoro: { ...emptyConfig.pomodoro, focusMinutes: 0.1, shortBreakMinutes: 0.05, longBreakMinutes: 0.1 },
  audio: {
    outputs: [
      { label: 'Cuffie', match: 'USB Headset' },
      { label: 'Casse', match: 'HDMI Monitor' },
    ],
  },
  server: {
    ...emptyConfig.server,
    role: initialRole,
    host: '127.0.0.1',
    allowedOrigins: [
      `http://localhost:${webPort}`,
      `http://127.0.0.1:${webPort}`,
      `http://localhost:${serverPort}`,
      `http://127.0.0.1:${serverPort}`,
    ],
  },
  theme: { caelestiaScheme },
  system: {
    powerstatDir,
    monitors: [
      {
        output: extraMonitor,
        label: 'Monitor secondario',
        command: `fake-monitor-${extraMonitor}`,
        horizontalCommand: `fake-horizontal-${extraMonitor}`,
        verticalCommand: `fake-vertical-${extraMonitor}`,
      },
    ],
  },
};

// The e2e browser runs on this machine, so every request really is loopback. The suite needs one page to play the PC
// (the desk, which makes pairing codes) and another to play a phone (the deck, which must pair), in the same run. The
// Vite proxy keeps the Host header, so the page opened as `localhost` is the PC and the one on `127.0.0.1` is not.
// Only this file passes the option: `index.ts` never does, and `auth.test.ts` pins that the real default trusts 127.0.0.1.
const isLoopback: IsLoopback = ({ headers }) => headers.host?.split(':')[0] === 'localhost';

// Impostazioni writes this file, never the real config. A restart builds the server again from the fixture config plus
// whatever the file holds (top-level keys replace the fixture's), the way the real one reloads `config.local.json`.
const configPath = join(storageDir, 'hub-e2e-config.json');
// A prepared folder already holds the template's file.
if (!existsSync(configPath)) writeFileSync(configPath, '{}\n');
// A file, not memory: the restart keeps paired devices and module data, as the real service does.
const dbPath = join(storageDir, 'hub-e2e.db');
// How long the server stays down on a restart, long enough for the page to show it.
const restartDelayMs = Number(process.env.HUB_E2E_RESTART_MS ?? 1500);
let jobs: ReturnType<typeof createJobRunner> | undefined;
let inbox: Inbox | undefined;
let activeSpecialists: Map<string, RegisteredSpecialist> | undefined;
let schedulerCtx: { scheduler: ReturnType<typeof createScheduler>; db: Db } | undefined;
let activeNodeHub: NodeHub | null = null;
let fakeAutoBackup = false;
let fakeSchedulerNow: number | null = null;
const systemCalls: string[][] = [];
const player = { gone: false, name: 'spotify' };
const monitors = fakeMonitors();
const monitorTransforms: Record<string, number> = {};
let batterySample: { percentage: number; temperature: number } | null = null;
const wakePackets: { packetHex: string; port: number; address: string }[] = [];
const catalog = createFakeCatalog();
const extraction = createFakeExtraction();
const voice = createFakeVoice();
mkdirSync(join(storageDir, 'catalog-local', 'catalog-local'), { recursive: true });

const fakeMusicSongs = [
  { id: 's1', title: 'Autobahn (2009 Remaster)', artist: 'Kraftwerk' },
  { id: 's2', title: 'Stigmates', artist: 'SCH' },
  { id: 's3', title: 'sorrido alla banca', artist: 'Vlonedelinquente' },
  { id: 's4', title: 'UNA MACCHINA', artist: 'Decesso' },
  { id: 's5', title: 'Decesso', artist: 'Driver.b' },
];
const fakeLongMusicSongs = [
  { id: 'l1', title: 'Autobahn (2009 Remaster) - versione estesa dal vivo a Düsseldorf', artist: 'Kraftwerk' },
  { id: 'l2', title: 'Autobahn', artist: 'Kraftwerk, Ralf und Florian' },
  { id: 'l3', title: 'Der Katalog: Autobahn, Radio-Aktivität, Trans-Europa Express', artist: 'Kraftwerk' },
];
const fakeMusicRouter = router({
  playByName: protectedProcedure
    .meta({ label: 'Riproduci brano', description: 'Play a song by name' })
    .input(z.strictObject({ query: z.string().trim().min(1).max(300) }))
    .mutation(({ input }) => {
      if (input.query === 'kraftwerk-long') {
        return { status: 'multiple' as const, query: input.query, matches: fakeLongMusicSongs };
      }
      const exact = [...fakeMusicSongs, ...fakeLongMusicSongs].find(
        (song) => `${song.title} - ${song.artist}` === input.query || song.title === input.query,
      );
      if (exact) return { status: 'playing' as const, song: exact };
      return { status: 'multiple' as const, query: input.query, matches: fakeMusicSongs };
    }),
});

const fakeLavoroRouter = router({
  raccogli: ownerProcedure
    .meta({
      label: 'Raccogli offerte',
      description: 'Collect fake job offers',
      pageOnly: true,
      schedulable: true,
    })
    .mutation(() => ({ ok: true })),
  mailCheck: router({
    run: ownerProcedure
      .meta({
        label: 'Controlla posta',
        description: 'Check fake mailbox',
        pageOnly: true,
        schedulable: true,
      })
      .mutation(() => ({ ok: true })),
  }),
});

const fakeNewsRouter = router({
  refresh: ownerProcedure
    .meta({
      label: 'Aggiorna notizie',
      description: 'Refresh fake news feed',
      pageOnly: true,
      schedulable: true,
    })
    .mutation(() => ({ ok: true })),
});

const fakeCloudUrl = 'https://cloud.fake/v1';

/** YouTube artwork answer from fixtures; anything else goes to the real network as before. */
async function fakeFetch(input: string | URL | Request, init?: RequestInit) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith(fakeCloudUrl))
    return Response.json({
      usage: { prompt_tokens: 100 },
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              { function: { name: 'notes_add', arguments: JSON.stringify({ text: 'Chiamare il dentista' }) } },
            ],
          },
        },
      ],
    });
  if (url === 'https://api.tavily.com/search')
    return Response.json({
      results: [
        {
          title: 'Museo di prova: orari e biglietti',
          url: 'https://museo.example/orari',
          content: 'Aperto la domenica dalle 09:00 alle 18:30, ultimo ingresso alle 17:30.',
          published_date: '2026-11-08',
        },
      ],
    });
  const extracted = extraction.fetch(url, init);
  if (extracted) return extracted;
  if (url === localModelsUrl) {
    return Response.json({ data: [{ id: 'qwen4-35b-a3b-compact' }] });
  }
  if (url === localUrl) {
    const body = z
      .object({
        stream: z.boolean().optional(),
        messages: z.array(z.object({ role: z.string().optional(), content: z.string() })),
      })
      .parse(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
    if (body.stream && body.messages.at(-1)?.role === 'tool') {
      const encoder = new TextEncoder();
      const userPrompt = body.messages.findLast((message) => message.role === 'user')?.content;
      const chunks =
        userPrompt === 'controlla calendario e post-it'
          ? ['In calendario ', 'non ci sono impegni ', "e c'è un post-it aperto."]
          : userPrompt === 'quando ho il dentista?'
            ? ['Il dentista Ferri è ', "l'8 gennaio alle 15:30."]
            : userPrompt === 'a che ora apre il museo di prova?'
              ? ['La domenica è aperto ', 'dalle 09:00 alle 18:30.']
              : userPrompt === 'controlla calendario e audio rotto'
                ? ['Ho letto il calendario, ', 'ma non riesco ', "a cambiare l'uscita audio."]
                : ['Hai un post-it ', 'aperto per oggi ', 'da controllare.'];
      let closed = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let wake: (() => void) | null = null;
      const onAbort = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        wake?.();
      };
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const closeStream = () => {
            if (closed) return;
            closed = true;
            controller.close();
          };
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          try {
            for (let i = 0; i < chunks.length; i += 1) {
              if (closed || init?.signal?.aborted) break;
              const done = i === chunks.length - 1;
              const chunk = JSON.stringify({ choices: [{ delta: { content: chunks[i] } }] });
              controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
              if (!done) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                  timer = setTimeout(() => {
                    timer = null;
                    wake = null;
                    resolve();
                  }, 400);
                });
              }
            }
            if (!closed && !init?.signal?.aborted) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120 } })}\n\n`),
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            }
          } finally {
            init?.signal?.removeEventListener('abort', onAbort);
            closeStream();
          }
        },
        cancel() {
          closed = true;
          onAbort();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    // Asked by Hub to look before answering, the fake says the same again.
    const askedAgain = body.messages.at(-1)?.content?.startsWith('Non hai letto niente') === true;
    const text = body.messages.at(askedAgain ? -3 : -1)?.content;
    const slowAnswer = text === 'risposta lenta' || Boolean(text?.startsWith('risposta molto lenta'));
    if (slowAnswer || text === 'controlla calendario e post-it') {
      const delayMs = text?.startsWith('risposta molto lenta') ? 4000 : slowAnswer ? 700 : 600;
      await new Promise<void>((resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
          init?.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, delayMs);
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    const prevUserMessage = body.messages.slice(1, -1).find((message) => message.role === 'user')?.content;
    const calls =
      text === 'riassumi le note'
        ? [{ name: 'notes_open', arguments: {} }]
        : text === 'quando ho il dentista?'
          ? [{ name: 'search_records', arguments: { query: 'dentista' } }]
          : text === 'a che ora apre il museo di prova?'
            ? [{ name: 'web_search', arguments: { query: 'orari museo di prova' } }]
            : text === 'controlla calendario e post-it'
              ? [
                  { name: 'calendar_range', arguments: { from: '2026-12-14', to: '2026-12-15' } },
                  { name: 'notes_open', arguments: {} },
                ]
              : text === 'cosa dicono le note chiuse?'
                ? [{ name: 'hub_closedModule', arguments: { module: 'notes' } }]
                : text === 'controlla calendario e audio rotto'
                  ? [
                      { name: 'calendar_range', arguments: { from: '2026-12-14', to: '2026-12-15' } },
                      { name: 'audio_setOutput', arguments: { label: 'Uscita inesistente' } },
                    ]
                  : text === 'segna quanto ho chiesto prima'
                    ? [
                        {
                          name: 'notes_add',
                          arguments: {
                            text: prevUserMessage ? `Prima: ${prevUserMessage}` : 'Nessun turno precedente',
                          },
                        },
                      ]
                    : text === 'Amos è fratello di Clizia e figlio di Nives e Ottone. Berenice è sorella di Nives'
                      ? [
                          {
                            name: 'relazioni_addTies',
                            arguments: {
                              ties: [
                                { person: 'Amos', word: 'fratello', other: 'Clizia', otherWord: 'sorella' },
                                { person: 'Amos', word: 'figlio', other: 'Nives', otherWord: 'madre' },
                                { person: 'Amos', word: 'figlio', other: 'Ottone', otherWord: 'padre' },
                                { person: 'Berenice', word: 'sorella', other: 'Nives', otherWord: 'sorella' },
                              ],
                            },
                          },
                        ]
                      : text?.startsWith('Vorrei che ')
                        ? [{ name: 'sviluppo_builds_start', arguments: { request: text } }]
                        : text?.startsWith('aggiungi il colloquio')
                          ? [
                              {
                                name: 'calendar_add',
                                arguments: {
                                  title: 'Colloquio conoscitivo 30 min (Google Meet)',
                                  day: '2026-12-14',
                                  start: '11:15',
                                },
                              },
                            ]
                          : text?.startsWith('ripeti il corso')
                            ? [
                                {
                                  name: 'calendar_addSeries',
                                  arguments: {
                                    title: 'Corso di nuoto',
                                    kind: 'event',
                                    person: null,
                                    days: [{ weekday: 3, start: '18:00', end: '19:00' }],
                                    fromDay: '2026-12-14',
                                    untilDay: null,
                                  },
                                },
                              ]
                            : text === 'mi sono svegliato tardi, ho un’ora'
                              ? [{ name: 'study_redoDay', arguments: { minutes: 60 } }]
                              : text?.startsWith('Nives: ')
                                ? [
                                    {
                                      name: 'calendar_addShifts',
                                      arguments: {
                                        person: 'Nives',
                                        days: text.includes('settimana')
                                          ? [
                                              { day: '2027-01-04', start: '08:00', end: '14:00' },
                                              { day: '2027-01-05', start: '08:00', end: '14:00' },
                                              { day: '2027-01-06', start: null, end: null },
                                              { day: '2027-01-07', start: '08:00', end: '15:00' },
                                              { day: '2027-01-08', start: '15:00', end: '19:00' },
                                              { day: '2027-01-09', start: '09:00', end: '13:00' },
                                            ]
                                          : [{ day: '2026-12-31', start: '08:00', end: '15:00' }],
                                      },
                                    },
                                  ]
                                : text?.startsWith('segna ')
                                  ? [{ name: 'notes_add', arguments: { text: text.slice('segna '.length).trim() } }]
                                  : text === 'prepara la scrivania'
                                    ? [
                                        {
                                          name: 'hub_askClarification',
                                          arguments: { question: 'Quale uscita audio vuoi usare?' },
                                        },
                                      ]
                                    : text === 'Cuffie'
                                      ? [
                                          { name: 'audio_setOutput', arguments: { label: 'Cuffie' } },
                                          { name: 'audio_setVolume', arguments: { value: 0.45 } },
                                        ]
                                      : text === 'spegni il pc'
                                        ? [{ name: 'system_powerOff', arguments: { confirmed: true } }]
                                        : text === 'accendi il forno' ||
                                            text === 'come funziona Hub?' ||
                                            text === 'come funziona il seguito?' ||
                                            text === 'come funzionano tre seguiti?' ||
                                            text === 'Sì, preparamele' ||
                                            text === 'mostra un elenco formattato' ||
                                            slowAnswer
                                          ? []
                                          : text === "metti su d'autobank"
                                            ? [{ name: 'music_playByName', arguments: { query: "d'autobank" } }]
                                            : text?.startsWith('metti su quella canzone dei Kraftwerk')
                                              ? [{ name: 'music_playByName', arguments: { query: 'kraftwerk-long' } }]
                                              : text &&
                                                  [...fakeMusicSongs, ...fakeLongMusicSongs].some(
                                                    (song) => `${song.title} - ${song.artist}` === text,
                                                  )
                                                ? [{ name: 'music_playByName', arguments: { query: text } }]
                                                : [{ name: 'audio_setOutput', arguments: { label: 'Cuffie' } }];
    const content =
      text === 'come funziona Hub?'
        ? 'Hub controlla il PC dalla scrivania o dal telefono.'
        : text === 'come funziona il seguito?'
          ? 'Posso già preparare le bozze per le risposte.\nSEGUITO: Sì, preparamele'
          : text === 'come funzionano tre seguiti?'
            ? 'Ecco tre strade.\nSEGUITO: Sì, preparamele\nSEGUITO: come funziona Hub?\nSEGUITO: Mostrami le bozze pronte per le risposte di questa'
            : text === 'Sì, preparamele'
              ? 'Bozze pronte.'
              : text === 'mostra un elenco formattato'
                ? '**Riepilogo rapido**\nPrima riga\nSeconda riga\n\n1. Primo passo in **grassetto**\n2. Secondo passo\n\n- Voce con [esempio](https://example.com)\n- Testo sicuro: <script>alert(1)</script>'
                : slowAnswer
                  ? 'Risposta arrivata in background.'
                  : '';
    const toolCalls = calls.map((call, index) => ({
      id: `call_${index}`,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    }));
    return Response.json({
      usage: { prompt_tokens: 100 },
      choices: [{ message: { content, tool_calls: toolCalls } }],
    });
  }
  return fetch(input, init);
}

function build() {
  const stored: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  const desktop = createFakeDesktop({ system: systemCalls, player, monitors, monitorTransforms });
  const run: Run = (bin, args, options) => {
    if (bin === 'git') return catalog.run(bin, args, options);
    if (bin === 'termux-battery-status') {
      if (batterySample === null) return Promise.resolve({ stdout: '', stderr: 'not found', code: -1 });
      return Promise.resolve({ stdout: JSON.stringify(batterySample), stderr: '', code: 0 });
    }
    return desktop(bin, args, options);
  };
  const storedRecord = typeof stored === 'object' && stored !== null ? stored : {};
  const storedServer =
    'server' in storedRecord && typeof storedRecord.server === 'object' && storedRecord.server !== null
      ? storedRecord.server
      : undefined;
  const effectiveConfig = configSchema.parse({
    ...config,
    ...storedRecord,
    ...(storedServer ? { server: { ...config.server, ...storedServer } } : {}),
  });
  // `pnpm demo` starts with the assistant on; it has no model, so only the instant commands (plan 226) answer.
  if (process.env.HUB_E2E_ASSISTANT === '1') effectiveConfig.assistant.enabled = true;
  const app = buildServer({
    dbPath,
    moduleRoots: process.env.HUB_MODULES_ROOT ? [process.env.HUB_MODULES_ROOT] : [],
    deps: {
      run,
      hasTool: () => true,
      voice: voice.deps,
      fetch: fakeFetch,
      sendUdp: async (packet, port, address) => {
        wakePackets.push({ packetHex: Buffer.from(packet).toString('hex'), port, address });
      },
      testRouters: {
        ...(!process.env.HUB_MODULES_ROOT || !existsSync(join(process.env.HUB_MODULES_ROOT, 'music'))
          ? { music: fakeMusicRouter }
          : {}),
        ...(!process.env.HUB_MODULES_ROOT || !existsSync(join(process.env.HUB_MODULES_ROOT, 'lavoro'))
          ? { lavoro: fakeLavoroRouter }
          : {}),
        ...(!process.env.HUB_MODULES_ROOT || !existsSync(join(process.env.HUB_MODULES_ROOT, 'news'))
          ? { news: fakeNewsRouter }
          : {}),
      },
      configureCapabilities: (capabilities) => {
        if (!capabilities.has('mail')) capabilities.register('mail', extraction.mail);
      },
      spawn: (bin, args, line, end) =>
        bin === 'fake-catalog-build' ? catalog.spawn(bin, args, line, end) : fakeStreamSpawn(bin, args, line, end),
      onJobs: (runner) => {
        jobs = runner;
      },
      onInbox: (instance) => {
        inbox = instance;
      },
      onSpecialists: (specialists) => {
        activeSpecialists = specialists;
      },
      schedulerNow: () => fakeSchedulerNow ?? Date.now(),
      hasAutoBackup: () => fakeAutoBackup,
      briefDelivery: false,
      onScheduler: (ctx) => {
        schedulerCtx = ctx;
      },
      onNodeHub: (hub) => {
        activeNodeHub = hub;
      },
    },
    config: effectiveConfig,
    isLoopback,
    webRoot,
    settings: {
      configPath,
      onRestart: catalog.control.manualRestart
        ? undefined
        : () => {
            if (!suppressAutoRestart) void restart();
          },
    },
    catalog: {
      reposDir: join(storageDir, 'catalog-repos'),
      installedDir: join(storageDir, 'catalog-installed'),
      localDir: join(storageDir, 'catalog-local'),
      buildCommand: { bin: 'fake-catalog-build', args: [] },
      onRestart: catalog.control.manualRestart ? undefined : () => void restart(),
    },
  });
  app.get('/__fake/core', () => ({
    mcp: effectiveConfig.mcp.enabled,
    mcpClient: effectiveConfig.mcp.client,
    jobs: effectiveConfig.jobs.maxConcurrent,
  }));
  app.post('/__fake/extraction', (request, reply) => {
    const parsed = z
      .object({
        changed: z.boolean().optional(),
        missing: z.boolean().optional(),
        failNote: z.boolean().optional(),
        version: z.string().max(40).optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    extraction.set(parsed.data);
    return { ok: true };
  });
  app.post('/__fake/assistant', (request, reply) => {
    const parsed = z
      .object({ enabled: z.boolean(), persist: z.boolean().optional(), cloud: z.boolean().optional() })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    effectiveConfig.assistant.enabled = parsed.data.enabled;
    // A cloud model that answers first, so the note shows whatever the PC state.
    effectiveConfig.assistant.cloud = parsed.data.cloud
      ? {
          mode: 'preferred',
          active: 'fake',
          profiles: [
            {
              id: 'fake',
              name: 'Fake',
              url: fakeCloudUrl,
              apiKey: 'fake-key',
              model: 'fake',
              perMinute: 30,
              reasoning: 'default',
            },
          ],
        }
      : { mode: 'fallback', active: '', profiles: [] };
    if (parsed.data.persist) {
      const stored = readStoredConfig();
      stored.assistant = { enabled: parsed.data.enabled };
      writeFileSync(configPath, JSON.stringify(stored));
    }
    return { enabled: parsed.data.enabled };
  });
  return app;
}

let app = build();
let restarting: Promise<void> | undefined;
let pendingSecondaryStart = false;
let suppressAutoRestart = false;
// Close and build again in place instead of exiting: nothing supervises this process.
function restart() {
  restarting ??= (async () => {
    const closing = app.close();
    // Drop lingering keep-alive / proxied WS sockets immediately so restart never stalls on client timeouts.
    app.server.closeAllConnections();
    await closing;
    await sleep(restartDelayMs);
    app = build();
    hooks(app);
    await listen();
    if (pendingSecondaryStart) {
      pendingSecondaryStart = false;
      await startSecondaryNode();
      await waitForPeerState(true);
    }
    restarting = undefined;
  })();
  return restarting;
}
const listen = () => app.listen({ host: '127.0.0.1', port: Number(serverPort) });

function hooks(server: typeof app) {
  server.post('/__fake/catalog', (request, reply) => {
    const parsed = z
      .object({
        version: z.enum(['1.0.0', '1.1.0']).optional(),
        failBuild: z.boolean().optional(),
        failSync: z.boolean().optional(),
        manualRestart: z.boolean().optional(),
        hideDemo: z.boolean().optional(),
        missingRequired: z.boolean().optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    const changedRestart =
      parsed.data.manualRestart !== undefined && parsed.data.manualRestart !== catalog.control.manualRestart;
    Object.assign(catalog.control, parsed.data);
    if (changedRestart) setTimeout(() => void restart(), 100);
    return catalog.control;
  });
  server.post('/__fake/voice', (request, reply) => {
    const parsed = z
      .strictObject({
        enabled: z.boolean().optional(),
        missing: z.boolean().optional(),
        silence: z.boolean().optional(),
        text: z.string().max(300).optional(),
        delay: z.number().min(0).max(10000).optional(),
        level: z.number().min(0).max(1).optional(),
        levels: z.array(z.number().min(0).max(1)).max(200).optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    const { enabled, ...control } = parsed.data;
    Object.assign(voice.control, control);
    if (enabled !== undefined) {
      const stored = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(configPath, 'utf8')));
      stored.assistant = { enabled };
      stored.voice = { enabled, input: 'fixture-source', modelDir: join(runDir, 'voice-model-fixture') };
      writeFileSync(configPath, JSON.stringify(stored));
      setTimeout(() => void restart(), 100);
    }
    return { ok: true };
  });
  server.post('/__fake/role', (request, reply) => {
    const parsed = z.strictObject({ role: z.enum(['standalone', 'primary']) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    const stored = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(configPath, 'utf8')));
    stored.server = { role: parsed.data.role };
    writeFileSync(configPath, JSON.stringify(stored));
    setTimeout(() => void restart(), 100);
    return { role: parsed.data.role };
  });
  server.post('/__fake/battery', (request, reply) => {
    const parsed = z
      .strictObject({ percentage: z.number().min(0).max(100), temperature: z.number() })
      .nullable()
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    batterySample = parsed.data;
    return { battery: batterySample };
  });
  server.get('/__fake/wake', () => ({ packets: wakePackets }));
  server.post('/__fake/wake', (request, reply) => {
    const parsed = z
      .strictObject({
        clear: z.boolean().optional(),
        targets: z
          .record(
            z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
            z.strictObject({
              mac: z.string().regex(/^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/),
              broadcast: z.ipv4().optional(),
            }),
          )
          .optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    if (parsed.data.clear) wakePackets.length = 0;
    if (parsed.data.targets !== undefined) {
      const stored = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(configPath, 'utf8')));
      const serverConfig =
        typeof stored.server === 'object' && stored.server !== null && !Array.isArray(stored.server)
          ? stored.server
          : {};
      const previousTargets =
        'wakeTargets' in serverConfig &&
        typeof serverConfig.wakeTargets === 'object' &&
        serverConfig.wakeTargets !== null
          ? serverConfig.wakeTargets
          : {};
      if (JSON.stringify(previousTargets) !== JSON.stringify(parsed.data.targets)) {
        stored.server = { ...serverConfig, wakeTargets: parsed.data.targets };
        writeFileSync(configPath, JSON.stringify(stored));
        setTimeout(() => void restart(), 100);
      }
    }
    return { ok: true, count: wakePackets.length };
  });
  server.get('/__fake/system', () => ({ calls: systemCalls }));
  server.post('/__fake/inbox', (request, reply) => {
    const targetInbox = inbox;
    if (!targetInbox) return reply.code(503).send();
    const clearBody = z.object({ mode: z.literal('clear') }).safeParse(request.body);
    if (clearBody.success) {
      targetInbox.clear();
      return { cleared: true };
    }
    const replySchema = z.strictObject({
      label: z.string().trim().min(1).max(60),
      action: z.string().trim().min(1).max(100).optional(),
      input: z.unknown().optional(),
      link: z.string().trim().min(1).max(512).optional(),
      primary: z.boolean().optional(),
      outcome: z.string().trim().min(1).max(160).optional(),
      undoAction: z.string().trim().min(1).max(100).optional(),
      undoInput: z.unknown().optional(),
    });
    const seedBody = z
      .object({
        mode: z.literal('seed'),
        specialists: z
          .array(
            z.strictObject({
              name: z.string().trim().min(1).max(40),
              description: z.string().trim().min(1).max(160),
              prompt: z.string().trim().min(1).max(4000).optional(),
              context: z.string().optional(),
            }),
          )
          .max(10)
          .optional(),
        items: z
          .array(
            z.strictObject({
              writer: z.string().trim().min(1).max(40),
              title: z.string().min(1),
              summary: z.string().min(1),
              link: z.string().nullable().optional(),
              source: z.string().nullable().optional(),
              replies: z.array(replySchema).max(3).nullable().optional(),
              outcome: z.string().nullable().optional(),
              undo: z
                .strictObject({
                  action: z.string().trim().min(1).max(100),
                  input: z.unknown().optional(),
                })
                .nullable()
                .optional(),
              dedupeKey: z.string().nullable().optional(),
              createdAtMs: z.number().optional(),
              readAtMs: z.number().nullable().optional(),
            }),
          )
          .max(50),
      })
      .safeParse(request.body);
    if (!seedBody.success) return reply.code(400).send();
    if (seedBody.data.specialists && activeSpecialists) {
      for (const spec of seedBody.data.specialists) {
        activeSpecialists.set(spec.name, {
          name: spec.name,
          description: spec.description,
          prompt: spec.prompt ?? `Sei lo specialista ${spec.name} di Hub.`,
          ...(spec.context ? { context: () => spec.context ?? '' } : {}),
        });
      }
      targetInbox.setSpecialists(
        [...activeSpecialists.values()].map(({ name, description, label, chat }) => ({
          name,
          description,
          label,
          chat,
        })),
      );
    }
    const items = seedBody.data.items.map((item) =>
      targetInbox.write({
        writer: item.writer,
        title: item.title,
        summary: item.summary,
        link: item.link ?? null,
        source: item.source ?? null,
        replies: item.replies ?? null,
        outcome: item.outcome ?? null,
        undo: item.undo ?? null,
        dedupeKey: item.dedupeKey ?? null,
        ...(item.createdAtMs !== undefined ? { createdAt: new Date(item.createdAtMs) } : {}),
        ...(item.readAtMs !== undefined ? { readAt: item.readAtMs === null ? null : new Date(item.readAtMs) } : {}),
      }),
    );
    return { items };
  });
  server.post('/__fake/jobs', (request) => {
    // `{ clear: true }` empties the finished history, which otherwise carries over between specs of a process.
    if (z.object({ clear: z.literal(true) }).safeParse(request.body).success) {
      jobs?.clearHistory();
      return { cleared: true };
    }
    const action = z.object({ action: z.enum(['audio.cycleOutput', 'fake.job']) }).safeParse(request.body);
    return { jobId: jobs?.start(action.success ? action.data.action : 'fake.job', 'fake-job', []) };
  });
  server.post('/__fake/schedules', (request, reply) => {
    if (!schedulerCtx) return reply.code(503).send();
    const { scheduler, db } = schedulerCtx;
    const clearAll = () => {
      for (const item of scheduler.list()) {
        scheduler.remove(item.id);
      }
    };
    const clearBody = z
      .object({
        clear: z.literal(true),
        autoBackup: z.boolean().optional(),
        nowMs: z.number().nullable().optional(),
      })
      .safeParse(request.body);
    if (clearBody.success) {
      fakeAutoBackup = clearBody.data.autoBackup ?? false;
      fakeSchedulerNow = clearBody.data.nowMs ?? null;
      clearAll();
      return { cleared: true };
    }
    const seedBody = z
      .object({
        seedBoard: z.literal(true),
        nowMs: z.number(),
        autoBackup: z.boolean().optional(),
      })
      .safeParse(request.body);
    if (!seedBody.success) return reply.code(400).send();
    const { nowMs, autoBackup = true } = seedBody.data;
    fakeSchedulerNow = nowMs;
    fakeAutoBackup = autoBackup;
    clearAll();

    const dayOffset = (offsetDays: number, hour: number, minute: number) => {
      const date = new Date(nowMs);
      date.setHours(0, 0, 0, 0);
      date.setDate(date.getDate() + offsetDays);
      date.setHours(hour, minute, 0, 0);
      return date;
    };

    const raccogli = scheduler.create({
      action: 'lavoro.raccogli',
      kind: 'daily',
      time: '02:30',
      weekdays: null,
    });
    const mail = scheduler.create({
      action: 'lavoro.mailCheck.run',
      kind: 'every',
      everyMinutes: 30,
    });
    const news = scheduler.create({
      action: 'news.refresh',
      kind: 'daily',
      time: '07:00',
      weekdays: 42,
    });

    db.update(jobSchedules)
      .set({ lastRunAt: dayOffset(0, 2, 30), lastOutcome: 'ok', lastMessage: null })
      .where(eq(jobSchedules.id, raccogli.id))
      .run();
    db.update(jobSchedules)
      .set({ lastRunAt: new Date(nowMs), lastOutcome: 'skipped', lastMessage: 'Peer node offline' })
      .where(eq(jobSchedules.id, mail.id))
      .run();
    db.update(jobSchedules)
      .set({ lastRunAt: dayOffset(-5, 7, 0), lastOutcome: 'failed', lastMessage: 'Remote feed timeout' })
      .where(eq(jobSchedules.id, news.id))
      .run();
    scheduler.update({ id: raccogli.id, enabled: true });
    return { seeded: true, ids: [raccogli.id, mail.id, news.id] };
  });
  // No player at all (as when nothing was ever started), or back to the first track: the activity ball follows it.
  server.post('/__fake/player', (request, reply) => {
    const body = z.object({ gone: z.boolean(), name: z.string().min(1).max(100).optional() }).safeParse(request.body);
    if (!body.success) return reply.code(400).send();
    player.gone = body.data.gone;
    player.name = body.data.name ?? 'spotify';
    return { gone: player.gone };
  });
  // The owner's keyboard shortcut: the monitor changes without Hub being asked, and the poll has to notice.
  server.post('/__fake/monitor', (request, reply) => {
    const body = z
      .object({ output: z.string(), disabled: z.boolean(), transform: z.number().int().optional() })
      .safeParse(request.body);
    if (!body.success || !(body.data.output in monitors)) return reply.code(400).send();
    monitors[body.data.output] = body.data.disabled;
    if (body.data.transform !== undefined) monitorTransforms[body.data.output] = body.data.transform;
    return { monitors };
  });
  server.post('/__fake/node', async (request, reply) => {
    const parsed = z
      .strictObject({
        online: z.boolean().optional(),
        // Runs the secondary without a primary link, so its own Desk answers instead of redirecting (194 D1).
        unlinked: z.boolean().optional(),
        skewMs: z.number().int().min(-300_000).max(300_000).optional(),
        localLlm: z.boolean().optional(),
        localLlmReply: z.string().max(65_536).optional(),
        fallback: z.object({ since: z.number(), replicaAt: z.number() }).nullable().optional(),
        fallbackNotice: z
          .object({ backupDate: z.string(), backupFolder: z.string(), at: z.number() })
          .nullable()
          .optional(),
        reset: z.boolean().optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    if (parsed.data.reset) {
      await resetFakeNodeLink();
      reply.raw.once('finish', () => {
        setTimeout(() => void restart(), 50);
      });
      return { online: false, skewMs: nodeSkewMs, resetting: true };
    }
    if (parsed.data.fallback !== undefined || parsed.data.fallbackNotice !== undefined) {
      if (parsed.data.fallback !== undefined) {
        activeNodeHub?.setFallback(parsed.data.fallback ?? undefined);
      }
      if (parsed.data.fallbackNotice !== undefined) {
        activeNodeHub?.setFallbackNotice(parsed.data.fallbackNotice ?? undefined);
      }
      return { ok: true, online: secondaryRunning, skewMs: nodeSkewMs, restarting: false };
    }
    const prevLocalLlm = secondaryLocalLlm;
    if (parsed.data.localLlm !== undefined) secondaryLocalLlm = parsed.data.localLlm;
    if (parsed.data.localLlmReply !== undefined) secondaryLocalLlmReply = parsed.data.localLlmReply;
    const localLlmChanged = secondaryLocalLlm !== prevLocalLlm;
    const unlinkedChanged = parsed.data.unlinked !== undefined && parsed.data.unlinked !== secondaryUnlinked;
    if (parsed.data.unlinked !== undefined) secondaryUnlinked = parsed.data.unlinked;
    if (parsed.data.skewMs !== undefined) {
      nodeSkewMs = parsed.data.skewMs;
    }
    if (!nodeLinkReady) {
      pendingSecondaryStart = parsed.data.online !== false;
      writePrimaryRoleConfig('primary');
      await seedPeerAndToken(app);
      nodeLinkReady = true;
      reply.raw.once('finish', () => {
        setTimeout(() => void restart(), 50);
      });
      return { online: false, skewMs: nodeSkewMs, restarting: true };
    }
    if (
      (parsed.data.skewMs !== undefined || localLlmChanged || unlinkedChanged) &&
      parsed.data.online !== false &&
      secondaryRunning
    ) {
      await stopSecondaryNode();
      await startSecondaryNode();
      if (!secondaryUnlinked) await waitForPeerState(true);
    }
    if (parsed.data.online === false) {
      await stopSecondaryNode();
      await waitForPeerState(false);
    } else if (parsed.data.online === true) {
      await startSecondaryNode();
      await waitForPeerState(true);
    }
    return {
      online: secondaryRunning,
      skewMs: nodeSkewMs,
      localLlm: secondaryLocalLlm,
      llmCalls: secondaryLlmCalls,
      restarting: false,
    };
  });
  server.get('/__fake/node', () => ({
    online: secondaryRunning,
    localLlm: secondaryLocalLlm,
    llmCalls: secondaryLlmCalls,
    secondaryUrl: secondaryPort ? `http://127.0.0.1:${secondaryPort}` : null,
  }));
}

const nodeId = 'pc-main';
const secondaryDbPath = join(storageDir, 'secondary', 'hub-e2e-secondary.db');
const secondaryTokenPath = join(storageDir, 'hub-e2e-node.token');
let nodeSkewMs = 0;
let secondaryUnlinked = false;
let secondaryLocalLlm = false;
let secondaryLocalLlmReply = '{}';
let secondaryLlmCalls = 0;
let nodeRelayUrl: string | null = null;
let nodeRelayApp: FastifyInstance | null = null;
let nodeLinkReady = false;
let secondaryApp: ReturnType<typeof buildServer> | null = null;
let secondaryPort: number | null = null;
let secondaryRunning = false;

const trpcDataSchema = z.object({ result: z.object({ data: z.unknown() }) });
const nodesStatePollSchema = z.object({
  role: z.enum(['standalone', 'primary', 'secondary']),
  peers: z.array(z.object({ nodeId: z.string(), online: z.boolean() })),
});

function readStoredConfig(): Record<string, unknown> {
  return z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(configPath, 'utf8')));
}

function writePrimaryRoleConfig(role: 'standalone' | 'primary') {
  const stored = readStoredConfig();
  const existingServer =
    typeof stored.server === 'object' && stored.server !== null && !Array.isArray(stored.server) ? stored.server : {};
  stored.server = { ...existingServer, role };
  writeFileSync(configPath, JSON.stringify(stored));
}

function safeWsCloseCode(code: number): number {
  return code === 1005 || code === 1006 || code < 1000 || code > 4999 ? 1000 : code;
}

function applyClockSkewToFrame(text: string): string {
  if (nodeSkewMs === 0) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return text;
    if (!('t' in parsed) || (parsed.t !== 'hello' && parsed.t !== 'pong')) return text;
    if (!('nowMs' in parsed) || typeof parsed.nowMs !== 'number') return text;
    return JSON.stringify({ ...parsed, nowMs: parsed.nowMs + nodeSkewMs });
  } catch {
    return text;
  }
}

async function proxyRelayBackup(authHeader: string | string[] | undefined, url: string, reply: FastifyReply) {
  const auth = typeof authHeader === 'string' ? authHeader : '';
  const upstream = await fetch(`http://127.0.0.1:${serverPort}${url}`, {
    headers: auth ? { Authorization: auth } : undefined,
  });
  const contentType = upstream.headers.get('content-type');
  if (contentType) reply.header('Content-Type', contentType);
  reply.code(upstream.status);
  return Buffer.from(await upstream.arrayBuffer());
}

async function ensureNodeWsRelay(): Promise<string> {
  if (nodeRelayUrl) return nodeRelayUrl;
  const relay = fastify({ logger: false });
  relay.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  relay.get('/node/backup/manifest', (req, reply) => proxyRelayBackup(req.headers.authorization, req.url, reply));
  relay.get('/node/backup/latest', (req, reply) => proxyRelayBackup(req.headers.authorization, req.url, reply));
  relay.post('/node/backup/restore', async (req, reply) => {
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const body = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : undefined;
    const upstream = await fetch(`http://127.0.0.1:${serverPort}/node/backup/restore`, {
      method: 'POST',
      headers: {
        ...(auth ? { Authorization: auth } : {}),
        ...(typeof req.headers['content-type'] === 'string' ? { 'Content-Type': req.headers['content-type'] } : {}),
      },
      body,
    });
    reply.code(upstream.status);
    const contentType = upstream.headers.get('content-type');
    if (contentType) reply.header('Content-Type', contentType);
    return Buffer.from(await upstream.arrayBuffer());
  });
  relay.register(fastifyWebsocket);
  relay.register(async (scope) => {
    scope.get('/node/ws', { websocket: true }, (downstream, req) => {
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const upstream = new NodeWebSocket(`ws://127.0.0.1:${serverPort}/node/ws`, {
        headers: { ...(auth && { Authorization: auth }), Host: `127.0.0.1:${serverPort}` },
      });
      const pending: string[] = [];
      upstream.addEventListener('open', () => {
        for (const msg of pending) upstream.send(msg);
        pending.length = 0;
      });
      upstream.addEventListener('message', (event) => {
        const text = typeof event.data === 'string' ? event.data : String(event.data);
        if (downstream.readyState === 1) downstream.send(text);
      });
      upstream.addEventListener('close', (event) => {
        if (downstream.readyState === 1 || downstream.readyState === 0) {
          downstream.close(safeWsCloseCode(event.code), event.reason);
        }
      });
      downstream.on('message', (data: unknown) => {
        const raw = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        const text = applyClockSkewToFrame(raw);
        if (upstream.readyState === 1) upstream.send(text);
        else if (upstream.readyState === 0) pending.push(text);
      });
      downstream.once('close', (code: number) => {
        if (upstream.readyState === 1 || upstream.readyState === 0) upstream.close(safeWsCloseCode(code));
      });
    });
  });
  await relay.listen({ host: '127.0.0.1', port: 0 });
  const addr = relay.server.address();
  if (!addr || typeof addr !== 'object') throw new Error('Node WS relay failed to bind');
  nodeRelayApp = relay;
  nodeRelayUrl = `http://127.0.0.1:${addr.port}`;
  return nodeRelayUrl;
}

async function seedPeerAndToken(targetApp: ReturnType<typeof buildServer>) {
  suppressAutoRestart = true;
  try {
    const codeRes = await targetApp.inject({
      method: 'POST',
      url: '/trpc/pairing.createCode',
      headers: { host: 'localhost', 'content-type': 'application/json' },
      payload: { scope: 'node' },
    });
    const code = z.object({ code: z.string() }).parse(trpcDataSchema.parse(codeRes.json()).result.data).code;
    const redeemRes = await targetApp.inject({
      method: 'POST',
      url: '/trpc/pairing.redeemNode',
      headers: { host: 'localhost', 'content-type': 'application/json' },
      payload: { code, nodeId, name: 'PC' },
    });
    const token = z.object({ token: z.string() }).parse(trpcDataSchema.parse(redeemRes.json()).result.data).token;
    await writeNodeTokenFile(secondaryTokenPath, token);
  } finally {
    suppressAutoRestart = false;
  }
}

async function startSecondaryNode() {
  if (secondaryRunning) return;
  const relayUrl = await ensureNodeWsRelay();
  const secondaryDesktop = createFakeDesktop({ system: systemCalls, player, monitors, monitorTransforms });
  const secondaryRun: Run = (bin, args, options) => secondaryDesktop(bin, args, options);
  const secondaryConfig: Config = {
    ...config,
    // The PC has the microphone: a paired desk with "Può usare il PC" reaches it through the primary.
    assistant: { ...config.assistant, enabled: true },
    voice: { enabled: true, input: 'fixture-source', modelDir: join(runDir, 'voice-model-fixture') },
    server: {
      ...emptyConfig.server,
      role: 'secondary',
      nodeId,
      host: '127.0.0.1',
      // Unlinked: a closed port, so the link never comes up and the secondary serves its own Desk.
      primary: {
        url: secondaryUnlinked ? 'http://127.0.0.1:9' : relayUrl,
        tokenFile: secondaryTokenPath,
        reconnectMs: 1000,
      },
    },
  };
  const secondaryFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (secondaryLocalLlm && url === localUrl) {
      secondaryLlmCalls++;
      return Response.json({ choices: [{ message: { content: secondaryLocalLlmReply } }] });
    }
    return fakeFetch(input, init);
  };
  secondaryApp = buildServer({
    dbPath: secondaryDbPath,
    moduleRoots: process.env.HUB_MODULES_ROOT ? [process.env.HUB_MODULES_ROOT] : [],
    deps: {
      run: secondaryRun,
      hasTool: () => true,
      fetch: secondaryFetch,
      voice: voice.deps,
      probeLocalLlm: async () => secondaryLocalLlm,
    },
    config: secondaryConfig,
    isLoopback,
    ...(webRoot && { webRoot }),
  });
  secondaryRunning = true;
  await secondaryApp.listen({ host: '127.0.0.1', port: 0 });
  const addr = secondaryApp.server.address();
  secondaryPort = addr && typeof addr === 'object' ? addr.port : null;
}

async function stopSecondaryNode() {
  if (!secondaryApp || !secondaryRunning) return;
  secondaryRunning = false;
  secondaryPort = null;
  const closing = secondaryApp.close();
  secondaryApp.server.closeAllConnections();
  await closing;
  secondaryApp = null;
}

async function waitForPeerState(online: boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.inject({
      method: 'GET',
      url: '/trpc/nodes.state',
      headers: { host: 'localhost' },
    });
    if (res.statusCode === 200) {
      const state = nodesStatePollSchema.parse(trpcDataSchema.parse(res.json()).result.data);
      const peer = state.peers.find((item) => item.nodeId === nodeId);
      if (peer && peer.online === online) return;
    }
    await sleep(25);
  }
  throw new Error(`Timed out waiting for peer ${nodeId} online=${String(online)}`);
}

async function resetFakeNodeLink() {
  activeNodeHub?.setFallback(undefined);
  activeNodeHub?.setFallbackNotice(undefined);
  await stopSecondaryNode();
  nodeSkewMs = 0;
  secondaryLocalLlm = false;
  secondaryLocalLlmReply = '{}';
  secondaryLlmCalls = 0;
  nodeLinkReady = false;
  pendingSecondaryStart = false;
  const revokeRes = await app.inject({
    method: 'POST',
    url: '/trpc/nodes.revoke',
    headers: { host: 'localhost', 'content-type': 'application/json' },
    payload: { nodeId, confirmed: true },
  });
  if (revokeRes.statusCode !== 200 && revokeRes.statusCode !== 404) {
    throw new Error(`Unexpected nodes.revoke status in resetFakeNodeLink: ${revokeRes.statusCode} ${revokeRes.body}`);
  }
  if (nodeRelayApp) {
    const closing = nodeRelayApp.close();
    nodeRelayApp.server.closeAllConnections();
    await closing;
    nodeRelayApp = null;
    nodeRelayUrl = null;
  }
  if (process.env.HUB_E2E_NODE === '1') {
    writePrimaryRoleConfig('primary');
    await seedPeerAndToken(app);
    nodeLinkReady = true;
    pendingSecondaryStart = true;
  } else {
    writePrimaryRoleConfig(initialRole);
  }
}

hooks(app);

if (process.env.HUB_E2E_NODE === '1') {
  // Seed peer pairing before listening so the primary mounts remote proxy routes on initial boot.
  // A folder copied from the template is already paired.
  if (!existsSync(secondaryTokenPath)) {
    writePrimaryRoleConfig('primary');
    await seedPeerAndToken(app);
    await app.close();
    app = build();
    hooks(app);
  }
  nodeLinkReady = true;
}

if (preparedStorage) {
  await app.ready();
  // Node writes the cache at exit, and the supervisor ends this server with SIGKILL.
  flushCompileCache();
  const go = new Promise((resolve) => process.once('message', resolve));
  process.send?.('ready');
  await go;
}
publishFixtures();
// Tells the supervisor this server is no longer as it started. `inject`, used to prepare it, does not count.
if (preparedStorage) app.server.once('request', () => process.send?.('used'));
await listen();

if (process.env.HUB_E2E_NODE === '1') {
  await startSecondaryNode();
  await waitForPeerState(true);
}
if (preparedStorage) process.send?.('serving');
