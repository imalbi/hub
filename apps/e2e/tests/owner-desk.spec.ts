import { expect, test } from './fixtures.ts';
import { pairDevice, revokeDevices } from './desktop.ts';
import { PHONE_URL } from './hosts.ts';

// Non-loopback host (`PHONE_URL`) at the desk viewport, starting unpaired.
test.use({ baseURL: PHONE_URL, storageState: { cookies: [], origins: [] } });

test('an unpaired remote /desk shows the desk pairing screen and no rail', async ({ page }) => {
  await page.goto('/desk');
  await expect(page.getByRole('heading', { name: 'Abbina questo dispositivo' })).toBeVisible();
  await expect(page.getByLabel('Nome del dispositivo')).toHaveValue('PC');
  await expect(page.getByText(/schermata Home/)).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Zone' })).toHaveCount(0);
});

test('an owner-desk device can use /desk, open /desk/settings and /desk/devices, mint deck and desk codes, and is returned to pairing on revocation', async ({
  page,
  pc,
}) => {
  const deviceName = 'Remote desk e2e';
  try {
    const response = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(response.ok()).toBe(true);
    const { code } = (await response.json()).result.data;

    await page.goto('/desk');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();

    await expect(page.getByRole('navigation', { name: 'Zone' })).toBeVisible();

    await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Impostazioni' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Impostazioni' })).toBeVisible();
    await page.getByRole('navigation', { name: 'Sezioni' }).getByRole('link', { name: 'Sistema e agenti' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Sistema e agenti' })).toBeVisible();

    await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Dispositivi' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Dispositivi' })).toBeVisible();

    const phones = page.getByRole('region', { name: 'Telefoni e tablet' });
    await expect(phones.getByText(deviceName, { exact: true })).toBeVisible();
    // Its own row: a chat spec cut short by a timeout can leave other Computer rows behind.
    await expect(
      phones.getByRole('listitem').filter({ hasText: deviceName }).getByText('Computer', { exact: true }),
    ).toBeVisible();

    // A paired owner-desk client mints deck codes and desk codes (owner, 2026-12-14: the servrino has no screen).
    await page.getByRole('button', { name: 'Collega un computer' }).click();
    await expect(page.getByRole('status', { name: 'Codice di abbinamento' })).toHaveText(/^\d{6}$/);
    await page.getByRole('button', { name: 'Genera codice' }).click();
    await expect(page.getByRole('status', { name: 'Codice di abbinamento' })).toHaveText(/^\d{6}$/);

    await revokeDevices(pc, deviceName);
    await expect(page.getByRole('heading', { name: 'Abbina questo dispositivo' })).toBeVisible({ timeout: 10_000 });
  } finally {
    await revokeDevices(pc, deviceName);
  }
});

function hasForbiddenError(payload: unknown): boolean {
  if (!Array.isArray(payload)) return false;
  return payload.some((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const error = Reflect.get(entry, 'error');
    if (typeof error !== 'object' || error === null) return false;
    const data = Reflect.get(error, 'data');
    if (typeof data !== 'object' || data === null) return false;
    return Reflect.get(data, 'code') === 'FORBIDDEN' && Reflect.get(data, 'httpStatus') === 403;
  });
}

test('a deck-scoped token paired against /desk is rejected with 403 on settings.core and devices.list', async ({
  page,
  pc,
  phone,
}) => {
  const deviceName = 'Deck token on desk e2e';
  try {
    const token = await pairDevice(pc, deviceName);
    await page.addInitScript((value) => localStorage.setItem('hub.token', value), token);

    const [settingsRes, devicesRes] = await Promise.all([
      phone.get('/trpc/settings.core', { headers: { authorization: `Bearer ${token}` } }),
      phone.get('/trpc/devices.list', { headers: { authorization: `Bearer ${token}` } }),
    ]);
    expect(settingsRes.status()).toBe(403);
    expect(devicesRes.status()).toBe(403);

    const browserDevicesRes = page.waitForResponse(
      (res) => res.url().includes('/trpc/') && res.url().includes('devices.list'),
    );
    await page.goto('/desk/devices');
    expect(hasForbiddenError(await (await browserDevicesRes).json())).toBe(true);

    const browserSettingsRes = page.waitForResponse(
      (res) => res.url().includes('/trpc/') && res.url().includes('settings.core'),
    );
    await page.goto('/desk/settings/core');
    expect(hasForbiddenError(await (await browserSettingsRes).json())).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem('hub.token'))).toBe(token);
  } finally {
    await revokeDevices(pc, deviceName);
  }
});
