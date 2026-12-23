import { readFileSync } from 'node:fs';
import { expect, test } from './fixtures.ts';
import { DECK_STATE, PHONE_URL, SERVER_URL, fakeStoragePath } from './hosts.ts';
import { fixture as pristine, schemeText, writeScheme } from './themes.ts';

test.use({ cleanServer: true });

const NOTE = 'Lasciata da un altro test';
const configFile = () => readFileSync(fakeStoragePath('hub-e2e-config.json'), 'utf8');

// The same test three times: each turn finds nothing of the one before, and leaves everything dirty on purpose.
for (const turn of [1, 2, 3])
  test(`turn ${turn} starts from the known state and cleans nothing`, async ({ pc, browser }) => {
    const read = async (path: string) => (await (await pc.get(`/trpc/${path}`)).json()).result.data;
    const write = async (path: string, data: unknown) => {
      const response = await pc.post(path, { data, headers: { 'content-type': 'application/json' } });
      expect(response.ok(), `${path} -> ${response.status()}`).toBe(true);
    };

    expect(JSON.stringify(await read('notes.open'))).not.toContain(NOTE);
    const { volume } = await read('audio.state');
    expect(volume).not.toBe(0.13);
    expect(configFile()).not.toContain('assistant');
    expect(schemeText()).toBe(pristine);

    // The deck paired once by the setup is still a known device on every server.
    const phone = await browser.newContext({ baseURL: PHONE_URL, storageState: DECK_STATE });
    const deck = await phone.newPage();
    await deck.goto('/deck');
    await expect(deck.getByRole('button', { name: /^Audio: Cuffie/ })).toBeVisible();
    await phone.close();

    // A database, the memory of the fake desktop, the config file, a fixture file.
    await write('/trpc/notes.add', { text: NOTE, forDay: '2026-11-14' });
    await write('/trpc/audio.setVolume', { value: 0.13 });
    await write(`${SERVER_URL}/__fake/assistant`, { enabled: true, persist: true });
    writeScheme((scheme) => {
      scheme.mode = scheme.mode === 'dark' ? 'light' : 'dark';
    });
    expect((await read('audio.state')).volume).toBe(0.13);
    expect(configFile()).toContain('assistant');
    expect(schemeText()).not.toBe(pristine);
  });
