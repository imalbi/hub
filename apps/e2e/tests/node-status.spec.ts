import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';

test('Sistema shows node battery status and high-temperature warning when available', async ({ page, request }) => {
  await request.post(`${SERVER_URL}/__fake/battery`, { data: null });
  try {
    await page.goto('/desk/system');
    await expect(page.getByRole('heading', { name: 'Questo PC' })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Nodo locale', exact: true })).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Nodo primario', exact: true })).toHaveCount(0);

    const normalRes = await request.post(`${SERVER_URL}/__fake/battery`, {
      data: { percentage: 82, temperature: 31.4 },
    });
    expect(normalRes.ok()).toBe(true);

    await page.reload();
    const row = page.getByRole('group', { name: 'Nodo locale', exact: true });
    await expect(row).toBeVisible();
    await expect(row).toContainText('82%, 31,4 °C');
    await expect(row).toContainText(/liberi/);
    await expect(row.getByRole('status', { name: 'Temperatura alta', exact: true })).toHaveCount(0);

    const hotRes = await request.post(`${SERVER_URL}/__fake/battery`, {
      data: { percentage: 76, temperature: 42.5 },
    });
    expect(hotRes.ok()).toBe(true);

    await page.reload();
    await expect(row).toBeVisible();
    await expect(row).toContainText('76%, 42,5 °C');
    await expect(row.getByRole('status', { name: 'Temperatura alta', exact: true })).toBeVisible();
  } finally {
    await request.post(`${SERVER_URL}/__fake/battery`, { data: null });
  }
});
