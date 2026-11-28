import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';

type AudioReadings = { volume: number | null; muted: boolean | null; micMuted: boolean | null };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// Exercise the nullable subscription contract without changing the shared fake desktop or other subscriptions.
async function controlAudio(page: Page) {
  let readings: AudioReadings = { volume: null, muted: null, micMuted: null };
  let push = () => {};
  await page.routeWebSocket(/\/trpc/, (socket) => {
    const server = socket.connectToServer();
    const updates = new Map<unknown, () => void>();
    push = () => {
      for (const send of updates.values()) send();
    };
    server.onMessage((message) => {
      const value: unknown = JSON.parse(message.toString());
      if (
        isObject(value) &&
        isObject(value.result) &&
        value.result.type === 'data' &&
        isObject(value.result.data) &&
        'micMuted' in value.result.data
      ) {
        const result = value.result;
        const data = value.result.data;
        const send = () =>
          socket.send(JSON.stringify({ ...value, result: { ...result, data: { ...data, ...readings } } }));
        updates.set(value.id, send);
        send();
      } else socket.send(message);
    });
  });
  return (next: AudioReadings) => {
    readings = next;
    push();
  };
}

const healthy: AudioReadings = { volume: 0.35, muted: false, micMuted: false };

test('failed audio reads stay unknown independently and recover without losing accessible controls', async ({
  page,
  pc,
}, info) => {
  const setAudio = await controlAudio(page);
  const deck = info.project.name === 'deck';
  if (!deck) await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto(deck ? '/deck' : '/desk/system');
  const audio = deck
    ? page.getByRole('button', { name: /^Audio:/ })
    : page.getByRole('region', { name: 'Audio', exact: true });
  if (deck) {
    await expect(audio).toHaveAccessibleName('Audio: Non disponibile');
    await expect(page.getByRole('button', { name: 'Microfono: Non disponibile' })).toBeDisabled();
    await audio.click();
  }
  const controls = deck ? page.getByRole('dialog') : audio;
  const slider = controls.getByRole('slider', { name: 'Volume', exact: true });
  const mute = controls.getByRole('button', { name: 'Silenzia uscita audio', exact: true });
  const mic = deck
    ? page.getByRole('button', { name: /^Microfono:/ })
    : controls.getByRole('button', { name: 'Silenzia microfono', exact: true });
  await expect(slider).toBeDisabled();
  await expect(slider).toHaveAttribute('aria-valuetext', 'Non disponibile');
  await expect(mute).toBeDisabled();
  await expect(mute).not.toHaveAttribute('aria-pressed');
  await expect(mic).toBeDisabled();
  if (!deck) await expect(mic).not.toHaveAttribute('aria-pressed');
  await expect(controls.getByRole('button', { name: 'Casse', exact: true })).toBeEnabled();
  if (!deck) {
    const readout = controls.getByText('Non disponibile', { exact: true }).first();
    const fits = await readout.evaluate(
      (element) =>
        element.scrollWidth <= element.clientWidth &&
        element.getBoundingClientRect().height <= Number.parseFloat(getComputedStyle(element).fontSize) * 2,
    );
    expect(fits).toBe(true);
  }
  await page.screenshot({ animations: 'disabled', path: info.outputPath('audio-unavailable.png') });

  setAudio({ ...healthy, micMuted: null });
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue('35');
  await expect(mute).toHaveAttribute('aria-pressed', 'false');
  await expect(mic).toBeDisabled();
  setAudio({ volume: null, muted: null, micMuted: true });
  await expect(slider).toBeDisabled();
  await expect(mic).toBeEnabled();
  if (deck) await expect(mic).toHaveAccessibleName('Microfono: Disattivato');
  else await expect(mic).toHaveAttribute('aria-pressed', 'true');
  setAudio({ volume: 0, muted: true, micMuted: false });
  await expect(slider).toHaveValue('0');
  await expect(slider).toHaveAttribute('aria-valuetext', '0%');
  await expect(mute).toHaveAttribute('aria-pressed', 'true');
  setAudio(healthy);
  await expect(slider).toHaveValue('35');
  await expect(slider).toBeEnabled();
  await expect(mic).toBeEnabled();
  await slider.focus();
  await page.keyboard.down('ArrowRight');
  await expect(slider).toHaveValue('36');
  setAudio({ volume: null, muted: null, micMuted: false });
  await expect(slider).toBeDisabled();
  await page.keyboard.up('ArrowRight');
  setAudio(healthy);
  await expect(slider).toHaveValue('35');
  if (deck) {
    await controls.getByRole('button', { name: 'Chiudi', exact: true }).click();
    await expect(audio).toHaveAccessibleName('Audio: Cuffie · 35%');
  } else {
    try {
      for (const size of ['small', 'medium', 'wide']) {
        setAudio({ volume: null, muted: null, micMuted: null });
        const saved = await pc.post('/trpc/layout.save', {
          data: { zone: 'overview', items: [{ widget: 'audio', size, x: 0, y: 0 }] },
        });
        expect(saved.ok()).toBe(true);
        await page.goto('/desk');
        const widget = page.locator('[data-widget="audio"]');
        await expect(widget.getByText('Non disponibile', { exact: true })).toBeVisible();
        await expect(widget.getByText(/\d+%/)).toHaveCount(0);
        if (size !== 'wide') await expect(widget.getByRole('button', { name: 'Casse', exact: true })).toBeEnabled();
        await page.screenshot({ animations: 'disabled', path: info.outputPath(`audio-${size}-unavailable.png`) });
        setAudio(healthy);
        await expect(widget.locator('[data-readout]')).toContainText('35');
      }
    } finally {
      await pc.post('/trpc/layout.reset', { data: { zone: 'overview' } });
    }
  }
});
