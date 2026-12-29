import type { Browser, BrowserContext, Route } from '@playwright/test';
import { expect, test, type APIRequestContext, type Page } from './fixtures.ts';
import { revokeDevices } from './desktop.ts';
import { PHONE_URL, SERVER_URL } from './hosts.ts';

interface VoiceSpy {
  tracksStopped: number;
  audioContextsCreated: number;
  audioContextsClosed: number;
  sourcesDisconnected: number;
  limitTimersCreated: number;
  limitTimersCleared: number;
  openFrames: number;
  framesRequested: number;
  framesCancelled: number;
  recorderStops: number;
}

type AudioMode = 'ok' | 'throw-ctor' | 'throw-source' | 'no-api';

interface VoiceFakeGlobal {
  spy: VoiceSpy;
  audioMode: AudioMode;
  level: number;
  emitError: () => void;
  setAudioMode: (mode: AudioMode) => void;
}

declare global {
  interface Window {
    voiceFake?: VoiceFakeGlobal;
  }
}

async function installVoiceFake(context: BrowserContext, initialMode: AudioMode = 'ok') {
  await context.addInitScript((mode: AudioMode) => {
    const spy: VoiceSpy = {
      tracksStopped: 0,
      audioContextsCreated: 0,
      audioContextsClosed: 0,
      sourcesDisconnected: 0,
      limitTimersCreated: 0,
      limitTimersCleared: 0,
      openFrames: 0,
      framesRequested: 0,
      framesCancelled: 0,
      recorderStops: 0,
    };

    const nativeSetTimeout = window.setTimeout.bind(window);
    const nativeClearTimeout = window.clearTimeout.bind(window);
    const nativeRaf = window.requestAnimationFrame.bind(window);
    const nativeCancelRaf = window.cancelAnimationFrame.bind(window);

    const limitTimerIds = new Set<number>();
    const activeFrameIds = new Set<number>();

    const wrappedSetTimeout = (handler: TimerHandler, timeout?: number, ...args: unknown[]): number => {
      const id = nativeSetTimeout(handler, timeout, ...args);
      if ((timeout === 30_000 || timeout === 25_000) && (new Error().stack ?? '').includes('phone-voice')) {
        limitTimerIds.add(id);
        spy.limitTimersCreated += 1;
      }
      return id;
    };
    Object.defineProperty(window, 'setTimeout', {
      value: wrappedSetTimeout,
      configurable: true,
      writable: true,
    });

    const wrappedClearTimeout = (id?: number): void => {
      if (typeof id === 'number' && limitTimerIds.delete(id)) {
        spy.limitTimersCleared += 1;
      }
      nativeClearTimeout(id);
    };
    Object.defineProperty(window, 'clearTimeout', {
      value: wrappedClearTimeout,
      configurable: true,
      writable: true,
    });

    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      const id = nativeRaf((time) => {
        if (activeFrameIds.delete(id)) {
          spy.openFrames = activeFrameIds.size;
        }
        callback(time);
      });
      activeFrameIds.add(id);
      spy.framesRequested += 1;
      spy.openFrames = activeFrameIds.size;
      return id;
    };

    window.cancelAnimationFrame = (id: number) => {
      if (activeFrameIds.delete(id)) {
        spy.framesCancelled += 1;
        spy.openFrames = activeFrameIds.size;
      }
      nativeCancelRaf(id);
    };

    let lastRecorder: FakeMediaRecorder | null = null;
    const setLastRecorder = (recorder: FakeMediaRecorder) => {
      lastRecorder = recorder;
    };
    let audioMode: AudioMode = mode;

    const fakeGlobal: VoiceFakeGlobal = {
      spy,
      audioMode,
      level: 0.4,
      emitError: () => {
        lastRecorder?.dispatchEvent(new Event('error'));
      },
      setAudioMode: (next: AudioMode) => {
        audioMode = next;
        fakeGlobal.audioMode = next;
      },
    };
    window.voiceFake = fakeGlobal;

    class FakeTrack {
      kind = 'audio';
      readyState: MediaStreamTrackState = 'live';
      stop() {
        if (this.readyState === 'ended') return;
        this.readyState = 'ended';
        spy.tracksStopped += 1;
      }
    }

    class FakeStream {
      private track = new FakeTrack();
      getTracks() {
        return [this.track];
      }
      getAudioTracks() {
        return [this.track];
      }
    }

    class FakeMediaRecorder extends EventTarget {
      static isTypeSupported(mime: string) {
        return mime.startsWith('audio/webm');
      }
      mimeType = 'audio/webm';
      state: RecordingState = 'inactive';

      constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
        super();
        if (options?.mimeType) {
          this.mimeType = options.mimeType.split(';')[0] ?? 'audio/webm';
        }
        setLastRecorder(this);
      }

      start(_timeslice?: number) {
        this.state = 'recording';
        const header = new Uint8Array([
          0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e,
          0x0f, 0x10,
        ]);
        const blob = new Blob([header], { type: this.mimeType });
        nativeSetTimeout(() => {
          if (this.state !== 'recording') return;
          const event = new Event('dataavailable');
          Object.defineProperty(event, 'data', { value: blob });
          this.dispatchEvent(event);
        }, 10);
      }

      stop() {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        spy.recorderStops += 1;
        this.dispatchEvent(new Event('stop'));
      }
    }

    class FakeAudioContext {
      state: AudioContextState = 'running';
      constructor() {
        if (audioMode === 'throw-ctor') {
          throw new Error('AudioContext blocked');
        }
        spy.audioContextsCreated += 1;
      }
      resume() {
        return Promise.resolve();
      }
      close() {
        if (this.state !== 'closed') {
          this.state = 'closed';
          spy.audioContextsClosed += 1;
        }
        return Promise.resolve();
      }
      createAnalyser() {
        return {
          fftSize: 256,
          getByteTimeDomainData(target: Uint8Array) {
            const amp = Math.round(Math.max(0, Math.min(1, fakeGlobal.level)) * 100);
            for (let i = 0; i < target.length; i += 1) {
              target[i] = i % 2 === 0 ? 128 + amp : 128 - amp;
            }
          },
        };
      }
      createMediaStreamSource(_stream: MediaStream) {
        if (audioMode === 'throw-source') {
          throw new Error('Source blocked');
        }
        return {
          connect() {
            return undefined;
          },
          disconnect() {
            spy.sourcesDisconnected += 1;
          },
        };
      }
    }

    Object.defineProperty(window, 'MediaRecorder', { value: FakeMediaRecorder, configurable: true, writable: true });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: () => Promise.resolve(new FakeStream()),
      },
      configurable: true,
    });

    if (mode === 'no-api') {
      Object.defineProperty(window, 'AudioContext', { value: undefined, configurable: true, writable: true });
    } else {
      Object.defineProperty(window, 'AudioContext', {
        value: FakeAudioContext,
        configurable: true,
        writable: true,
      });
    }
  }, initialMode);
}

async function readSpy(page: Page): Promise<VoiceSpy> {
  return page.evaluate(() => {
    const spy = window.voiceFake?.spy;
    if (!spy) throw new Error('voice fake missing');
    return { ...spy };
  });
}

async function pairPhone(browser: Browser, pc: APIRequestContext, deviceName: string, audioMode: AudioMode = 'ok') {
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 375, height: 812 },
  });
  await installVoiceFake(context, audioMode);
  const page = await context.newPage();
  const codeRes = await pc.post('/trpc/pairing.createCode', {
    data: { scope: 'owner-desk' },
    headers: { 'content-type': 'application/json' },
  });
  expect(codeRes.ok()).toBe(true);
  const code = (await codeRes.json()).result.data.code;
  await page.goto('/chat');
  await page.getByLabel('Codice').fill(code);
  await page.getByLabel('Nome del dispositivo').fill(deviceName);
  await page.getByRole('button', { name: 'Abbina' }).click();
  await expect(page.getByPlaceholder('Chiedi a Hub')).toBeVisible({ timeout: 15_000 });
  return { context, page };
}

function isTranscribeUrl(url: string): boolean {
  return url.includes('voice.transcribeClip');
}

function makeTranscribeResponse(text: string) {
  return {
    result: {
      data: { text },
    },
  };
}

function voiceStatus(page: Page) {
  return page.locator('[data-phone-composer]').getByRole('status');
}

test('cancel while recording uploads nothing, releases handles, announces cancel, and restores focus', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Voice Cancel ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhone(browser, pc, deviceName);

  const uploads: string[] = [];
  await page.route('**/trpc/*', async (route, request) => {
    if (!isTranscribeUrl(request.url())) return route.fallback();
    uploads.push(request.url());
    await route.fulfill({ json: makeTranscribeResponse('non deve arrivare') });
  });

  try {
    const startMic = page.getByRole('button', { name: 'Parla', exact: true });
    await startMic.click();

    await expect(page.getByRole('button', { name: 'Annulla e butta via', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Ferma registrazione', exact: true })).toBeVisible();
    await expect(page.getByRole('timer')).toContainText('0:00 di 0:30');
    await expect(page.locator('[data-voice-levels]')).toBeVisible();
    await expect(voiceStatus(page)).toHaveText('Registrazione avviata');

    // Cancel via X button.
    await page.getByRole('button', { name: 'Annulla e butta via', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Parla', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Parla', exact: true })).toBeFocused();
    await expect(voiceStatus(page)).toHaveText('Registrazione annullata');
    await expect(page.getByPlaceholder('Chiedi a Hub')).toHaveValue('');
    expect(uploads).toHaveLength(0);

    const spyAfterX = await readSpy(page);
    expect(spyAfterX.tracksStopped).toBe(1);
    expect(spyAfterX.audioContextsClosed).toBe(1);
    expect(spyAfterX.sourcesDisconnected).toBe(1);
    expect(spyAfterX.limitTimersCleared).toBe(spyAfterX.limitTimersCreated);
    expect(spyAfterX.openFrames).toBe(0);

    // Cancel via Escape also uploads nothing and releases handles.
    await page.getByRole('button', { name: 'Parla', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Ferma registrazione', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Parla', exact: true })).toBeFocused();
    expect(uploads).toHaveLength(0);

    const spyAfterEsc = await readSpy(page);
    expect(spyAfterEsc.tracksStopped).toBe(2);
    expect(spyAfterEsc.audioContextsClosed).toBe(2);
    expect(spyAfterEsc.sourcesDisconnected).toBe(2);
    expect(spyAfterEsc.limitTimersCleared).toBe(spyAfterEsc.limitTimersCreated);
    expect(spyAfterEsc.openFrames).toBe(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('cancel while transcribing drops the late result even after a new recording has started', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Voice Late ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhone(browser, pc, deviceName);

  const pending: Route[] = [];
  let requestCount = 0;
  await page.route('**/trpc/*', async (route, request) => {
    if (!isTranscribeUrl(request.url())) return route.fallback();
    requestCount += 1;
    pending.push(route);
  });

  try {
    // Recording 1 -> stop -> transcribing.
    await page.getByRole('button', { name: 'Parla', exact: true }).click();
    await page.waitForTimeout(30);
    await page.getByRole('button', { name: 'Ferma registrazione', exact: true }).click();
    await expect(page.locator('[data-voice-bar]').getByText('Trascrizione in corso')).toBeVisible();
    await expect.poll(() => pending.length).toBe(1);

    // Cancel while transcribing.
    await page.getByRole('button', { name: 'Annulla e butta via', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Parla', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Parla', exact: true })).toBeFocused();
    await expect(voiceStatus(page)).toHaveText('Registrazione annullata');

    // Start recording 2 BEFORE the stale request 1 resolves.
    await page.getByRole('button', { name: 'Parla', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Ferma registrazione', exact: true })).toBeVisible();

    // Release stale request 1 with old text.
    await pending[0]?.fulfill({ json: makeTranscribeResponse('vecchio testo scartato') }).catch(() => undefined);
    await page.waitForTimeout(100);

    // Recording 2 must stay active and the field must stay empty with no error toast.
    await expect(page.getByRole('button', { name: 'Ferma registrazione', exact: true })).toBeVisible();
    await expect(page.getByPlaceholder('Chiedi a Hub')).toHaveValue('');
    await expect(page.getByText('Trascrizione non riuscita')).toHaveCount(0);

    // Now stop recording 2 and let request 2 complete.
    await page.getByRole('button', { name: 'Ferma registrazione', exact: true }).click();
    await expect.poll(() => pending.length).toBe(2);
    await pending[1]?.fulfill({ json: makeTranscribeResponse('nuovo testo tenuto') });

    // Text lands in the field and is NOT sent.
    await expect(page.getByPlaceholder('Chiedi a Hub')).toHaveValue('nuovo testo tenuto');
    expect(await page.getByText('nuovo testo tenuto').evaluateAll((els) => els.map((el) => el.tagName))).toEqual([
      'TEXTAREA',
    ]);
    expect(requestCount).toBe(2);

    const spy = await readSpy(page);
    expect(spy.tracksStopped).toBe(2);
    expect(spy.audioContextsClosed).toBe(2);
    expect(spy.limitTimersCleared).toBe(spy.limitTimersCreated);
    expect(spy.openFrames).toBe(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('30 second limit shows warning before stopping, announces only state changes, transcribes without sending, and releases handles', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Voice Limit ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhone(browser, pc, deviceName);

  let uploads = 0;
  await page.route('**/trpc/*', async (route, request) => {
    if (!isTranscribeUrl(request.url())) return route.fallback();
    uploads += 1;
    await route.fulfill({ json: makeTranscribeResponse('frase al limite') });
  });

  try {
    await page.clock.install();
    await page.getByRole('button', { name: 'Parla', exact: true }).click();
    await expect(page.getByRole('timer')).toContainText('0:00 di 0:30');

    // Observe polite status announcements while time advances.
    await voiceStatus(page).evaluate((el) => {
      const seen: string[] = [];
      Object.assign(window, { __voiceAnnouncements: seen });
      new MutationObserver(() => {
        const text = el.textContent?.trim() ?? '';
        if (text) seen.push(text);
      }).observe(el, { characterData: true, childList: true, subtree: true });
    });

    await page.clock.runFor(5_200);
    await expect(page.getByRole('timer')).toContainText('0:05 di 0:30');
    expect(await page.evaluate(() => Reflect.get(window, '__voiceAnnouncements'))).toEqual([]);

    // At 25 s the bar signals the approaching limit and announces once.
    await page.clock.runFor(20_000);
    await expect(page.getByRole('timer')).toContainText('0:25 di 0:30');
    await expect(page.locator('[data-voice-bar]')).toHaveAttribute('data-near-limit', 'true');
    expect(await page.evaluate(() => Reflect.get(window, '__voiceAnnouncements'))).toEqual([
      'Cinque secondi al limite',
    ]);

    // At 30 s it stops automatically and transcribes without sending.
    await page.clock.runFor(5_000);
    await expect.poll(() => uploads).toBe(1);
    await expect(page.getByPlaceholder('Chiedi a Hub')).toHaveValue('frase al limite');
    expect(await page.getByText('frase al limite').evaluateAll((els) => els.map((el) => el.tagName))).toEqual([
      'TEXTAREA',
    ]);

    const spy = await readSpy(page);
    expect(spy.tracksStopped).toBe(1);
    expect(spy.audioContextsClosed).toBe(1);
    expect(spy.limitTimersCleared).toBe(spy.limitTimersCreated);
    expect(spy.openFrames).toBe(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('unreadable level shows time only, still transcribes, and releases handles including AudioContext when source fails', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Voice NoLevel ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhone(browser, pc, deviceName, 'throw-ctor');

  await page.route('**/trpc/*', async (route, request) => {
    if (!isTranscribeUrl(request.url())) return route.fallback();
    await route.fulfill({ json: makeTranscribeResponse('solo tempo') });
  });

  try {
    await page.getByRole('button', { name: 'Parla', exact: true }).click();
    await expect(page.getByRole('timer')).toContainText('0:00 di 0:30');
    await expect(page.locator('[data-voice-levels]')).toHaveCount(0);

    await page.waitForTimeout(30);
    await page.getByRole('button', { name: 'Ferma registrazione', exact: true }).click();
    await expect(page.getByPlaceholder('Chiedi a Hub')).toHaveValue('solo tempo');

    const spy1 = await readSpy(page);
    expect(spy1.tracksStopped).toBe(1);
    expect(spy1.audioContextsCreated).toBe(0);
    expect(spy1.limitTimersCleared).toBe(spy1.limitTimersCreated);
    expect(spy1.openFrames).toBe(0);

    // Source failure after AudioContext creation closes the context right away.
    await page.evaluate(() => window.voiceFake?.setAudioMode('throw-source'));
    await page.getByPlaceholder('Chiedi a Hub').fill('');
    await page.getByRole('button', { name: 'Parla', exact: true }).click();
    await expect(page.getByRole('timer')).toContainText('0:00 di 0:30');
    await expect(page.locator('[data-voice-levels]')).toHaveCount(0);
    await page.getByRole('button', { name: 'Annulla e butta via', exact: true }).click();

    const spy2 = await readSpy(page);
    expect(spy2.tracksStopped).toBe(2);
    expect(spy2.audioContextsCreated).toBe(1);
    expect(spy2.audioContextsClosed).toBe(1);
    expect(spy2.limitTimersCleared).toBe(spy2.limitTimersCreated);
    expect(spy2.openFrames).toBe(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('handles are released on recorder error and on unmount without uploading', async ({ browser, pc }) => {
  const deviceName = `iPhone Voice Release ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhone(browser, pc, deviceName);

  let uploads = 0;
  await page.route('**/trpc/*', async (route, request) => {
    if (!isTranscribeUrl(request.url())) return route.fallback();
    uploads += 1;
    await route.fulfill({ json: makeTranscribeResponse('mai') });
  });

  try {
    // Error path.
    await page.getByRole('button', { name: 'Parla', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Ferma registrazione', exact: true })).toBeVisible();
    await page.evaluate(() => window.voiceFake?.emitError());
    await expect(page.getByText('Trascrizione non riuscita')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Parla', exact: true })).toBeVisible();

    const spyErr = await readSpy(page);
    expect(spyErr.tracksStopped).toBe(1);
    expect(spyErr.audioContextsClosed).toBe(1);
    expect(spyErr.limitTimersCleared).toBe(spyErr.limitTimersCreated);
    expect(spyErr.openFrames).toBe(0);
    expect(uploads).toBe(0);

    // Unmount path: leave the page while recording.
    await page.getByRole('button', { name: 'Parla', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Ferma registrazione', exact: true })).toBeVisible();
    await page.evaluate(() => {
      window.history.pushState({}, '', '/desk');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page).toHaveURL(/\/desk\/?$/);
    await expect.poll(async () => (await readSpy(page)).tracksStopped).toBe(2);

    const spyUnmount = await readSpy(page);
    expect(spyUnmount.audioContextsClosed).toBe(2);
    expect(spyUnmount.limitTimersCleared).toBe(spyUnmount.limitTimersCreated);
    expect(spyUnmount.openFrames).toBe(0);
    expect(uploads).toBe(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('level bars move with voice when motion is allowed, and reduced motion disables spinner', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Voice Level ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  const { context, page } = await pairPhone(browser, pc, deviceName);
  const pending: Route[] = [];
  await page.route('**/trpc/*', async (route, request) => {
    if (!isTranscribeUrl(request.url())) return route.fallback();
    pending.push(route);
  });

  try {
    // Normal motion: level bar heights react to audio level.
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
      if (window.voiceFake) window.voiceFake.level = 0.02;
    });
    await page.getByRole('button', { name: 'Parla', exact: true }).click();
    const bars = page.locator('[data-voice-levels] > span');
    await expect(bars.first()).toBeVisible();
    await page.waitForTimeout(220);
    const quietSum = await bars.evaluateAll((nodes) =>
      nodes.reduce((sum, node) => sum + node.getBoundingClientRect().height, 0),
    );

    await page.evaluate(() => {
      if (window.voiceFake) window.voiceFake.level = 0.9;
    });
    await page.waitForTimeout(260);
    const loudSum = await bars.evaluateAll((nodes) =>
      nodes.reduce((sum, node) => sum + node.getBoundingClientRect().height, 0),
    );
    expect(loudSum).toBeGreaterThan(quietSum);

    // Reduced motion: spinner while transcribing does not animate.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: 'Ferma registrazione', exact: true }).click();
    await expect(page.locator('[data-voice-bar]').getByText('Trascrizione in corso')).toBeVisible();
    const spinnerAnim = await page
      .locator('[data-voice-bar] svg')
      .nth(1)
      .evaluate((el) => getComputedStyle(el).animationName);
    expect(spinnerAnim).toBe('none');

    await expect.poll(() => pending.length).toBe(1);
    await pending[0]?.fulfill({ json: makeTranscribeResponse('ok livello') });
    await expect(page.getByPlaceholder('Chiedi a Hub')).toHaveValue('ok livello');
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});
