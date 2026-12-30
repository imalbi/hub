import { dockOf } from './dock.ts';
import { expect, test, type APIRequestContext } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';

const PHONE = { width: 375, height: 812 };
const DESK = { width: 1920, height: 1080 };

async function seedWriters(pc: APIRequestContext, count: number, prefix = 'w', read = false) {
  const clearRes = await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } });
  expect(clearRes.ok()).toBe(true);
  const base = Date.now() - count * 60_000;
  const items = Array.from({ length: count }, (_, i) => ({
    writer: `${prefix}-${String(i + 1).padStart(2, '0')}`,
    title: `Titolo ${i + 1}`,
    summary: `Aggiornamento di esempio numero ${i + 1}.`,
    dedupeKey: `e2e-slide-${prefix}-${i + 1}-${base}`,
    createdAtMs: base + i * 60_000,
    ...(read ? { readAtMs: base + i * 60_000 } : {}),
  }));
  const res = await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'seed', items } });
  expect(res.ok()).toBe(true);
}

test('phone: inbox list and thread stay mounted, slide, restore scroll and focus, and keep hidden view out of Tab', async ({
  page,
  pc,
}) => {
  // Seed read rows so removing the 20px unread badge does not shorten scrollHeight by 3px at the bottom.
  await seedWriters(pc, 14, 'servizio', true);
  await page.setViewportSize(PHONE);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/desk/assistant?tab=inbox');

  const listLayer = page.locator('[data-inbox-layer="list"]');
  const threadLayer = page.locator('[data-inbox-layer="thread"]');
  await expect(listLayer).toBeVisible();
  await expect(threadLayer).toHaveAttribute('inert', '');

  const scroller = listLayer.locator('.overflow-y-auto').first();
  await expect.poll(async () => scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

  // Target an older row near the bottom so the list must scroll.
  const targetRow = listLayer.getByRole('button', { name: /Servizio 02, Aggiornamento di esempio numero 2\./ });
  await targetRow.scrollIntoViewIfNeeded();
  const savedScroll = await scroller.evaluate((el) => el.scrollTop);
  expect(savedScroll).toBeGreaterThan(100);

  await targetRow.click();
  await expect(page).toHaveURL(/\/desk\/assistant\?tab=inbox&writer=servizio-02/);
  await expect(listLayer).toHaveAttribute('inert', '');
  await expect(threadLayer).not.toHaveAttribute('inert');
  const backButton = threadLayer.getByRole('button', { name: "Torna all'inbox", exact: true });
  await expect(backButton).toBeVisible();
  await expect(backButton).toBeFocused();

  // Hidden list layer stays mounted in DOM with its scroll intact and Tab never lands inside it.
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(savedScroll);
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('Tab');
    const inList = await page.evaluate(() => {
      const list = document.querySelector('[data-inbox-layer="list"]');
      return list ? list.contains(document.activeElement) : false;
    });
    expect(inList).toBe(false);
  }

  // Wait for the 260ms slide transition to settle cleanly.
  await expect
    .poll(async () => threadLayer.evaluate((el) => getComputedStyle(el).transform))
    .toMatch(/matrix\(1, 0, 0, 1, 0, 0\)|none/);
  await expect.poll(async () => listLayer.evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden');

  await backButton.click();
  await expect(page).toHaveURL(/\/desk\/assistant\?tab=inbox$/);
  await expect(threadLayer).toHaveAttribute('inert', '');
  await expect(listLayer).not.toHaveAttribute('inert');
  await expect(targetRow).toBeFocused();
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(savedScroll);

  // Hidden thread layer must be out of reach of Tab.
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Tab');
    const inThread = await page.evaluate(() => {
      const thread = document.querySelector('[data-inbox-layer="thread"]');
      return thread ? thread.contains(document.activeElement) : false;
    });
    expect(inThread).toBe(false);
  }
});

test('phone: reversing midway restores list cleanly with no stuck hidden state', async ({ page, pc }) => {
  await seedWriters(pc, 14, 'inverso', true);
  await page.setViewportSize(PHONE);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/desk/assistant?tab=inbox');

  const listLayer = page.locator('[data-inbox-layer="list"]');
  const threadLayer = page.locator('[data-inbox-layer="thread"]');
  const scroller = listLayer.locator('.overflow-y-auto').first();
  const targetRow = listLayer.getByRole('button', { name: /Inverso 03, Aggiornamento di esempio numero 3\./ });
  await targetRow.scrollIntoViewIfNeeded();
  const savedScroll = await scroller.evaluate((el) => el.scrollTop);
  expect(savedScroll).toBeGreaterThan(50);

  await targetRow.click();
  const midTransform = await page.evaluate(async () => {
    const thread = document.querySelector<HTMLElement>('[data-inbox-layer="thread"]')!;
    await new Promise((r) => setTimeout(r, 70));
    const tx = new DOMMatrixReadOnly(getComputedStyle(thread).transform).m41;
    const width = thread.getBoundingClientRect().width;
    thread.querySelector<HTMLButtonElement>('button[aria-label="Torna all\'inbox"]')?.click();
    return { tx, width };
  });
  expect(midTransform.tx).toBeGreaterThan(0);
  expect(midTransform.tx).toBeLessThan(midTransform.width);

  await expect(listLayer).not.toHaveAttribute('inert');
  await expect(threadLayer).toHaveAttribute('inert', '');
  await expect.poll(async () => listLayer.evaluate((el) => getComputedStyle(el).visibility)).toBe('visible');
  await expect
    .poll(async () => listLayer.evaluate((el) => new DOMMatrixReadOnly(getComputedStyle(el).transform).m41))
    .toBe(0);
  await expect.poll(async () => threadLayer.evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden');
  await expect(targetRow).toBeFocused();
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(savedScroll);
});

test('phone: reduced motion switches list and thread instantly', async ({ page, pc }) => {
  await seedWriters(pc, 10, 'fermo');
  await page.setViewportSize(PHONE);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/desk/assistant?tab=inbox');

  const listLayer = page.locator('[data-inbox-layer="list"]');
  const threadLayer = page.locator('[data-inbox-layer="thread"]');
  const targetRow = listLayer.getByRole('button', { name: /Fermo 05, Aggiornamento di esempio numero 5\./ });
  await expect(targetRow).toBeVisible();

  await targetRow.click();
  const threadSnapshot = await threadLayer.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      transitionDuration: s.transitionDuration,
      tx: new DOMMatrixReadOnly(s.transform).m41,
      visibility: s.visibility,
    };
  });
  expect(threadSnapshot.tx).toBe(0);
  expect(threadSnapshot.visibility).toBe('visible');
  expect(threadSnapshot.transitionDuration).toMatch(/^(0s)(, 0s)*$/);

  await threadLayer.getByRole('button', { name: "Torna all'inbox", exact: true }).click();
  const listSnapshot = await listLayer.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      transitionDuration: s.transitionDuration,
      tx: new DOMMatrixReadOnly(s.transform).m41,
      visibility: s.visibility,
    };
  });
  expect(listSnapshot.tx).toBe(0);
  expect(listSnapshot.visibility).toBe('visible');
  expect(listSnapshot.transitionDuration).toMatch(/^(0s)(, 0s)*$/);
});

test('phone: direct link to thread keeps list underneath and Back lands on inbox list', async ({ page, pc }) => {
  await seedWriters(pc, 6, 'diretto');
  await page.setViewportSize(PHONE);
  await page.goto('/desk/assistant?tab=inbox&writer=diretto-04');

  const listLayer = page.locator('[data-inbox-layer="list"]');
  const threadLayer = page.locator('[data-inbox-layer="thread"]');
  await expect(threadLayer).not.toHaveAttribute('inert');
  await expect(listLayer).toHaveAttribute('inert', '');
  await expect(threadLayer.getByText('Aggiornamento di esempio numero 4.')).toBeVisible();

  await threadLayer.getByRole('button', { name: "Torna all'inbox", exact: true }).click();
  await expect(page).toHaveURL(/\/desk\/assistant\?tab=inbox$/);
  await expect(listLayer).not.toHaveAttribute('inert');
  await expect(threadLayer).toHaveAttribute('inert', '');
  await expect(listLayer.getByRole('button', { name: /Diretto 04/ })).toBeVisible();
});

test('phone: browser back skips Hub slide animation and restores list scroll and focus', async ({ page, pc }) => {
  await seedWriters(pc, 14, 'storia', true);
  await page.setViewportSize(PHONE);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/desk/assistant?tab=inbox');

  const listLayer = page.locator('[data-inbox-layer="list"]');
  const threadLayer = page.locator('[data-inbox-layer="thread"]');
  const stage = page.locator('[data-inbox-stage]');
  const scroller = listLayer.locator('.overflow-y-auto').first();
  const targetRow = listLayer.getByRole('button', { name: /Storia 02, Aggiornamento di esempio numero 2\./ });
  await targetRow.scrollIntoViewIfNeeded();
  const savedScroll = await scroller.evaluate((el) => el.scrollTop);
  expect(savedScroll).toBeGreaterThan(50);

  await targetRow.click();
  await expect(page).toHaveURL(/\/desk\/assistant\?tab=inbox&writer=storia-02/);
  await expect.poll(async () => listLayer.evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden');

  await page.goBack();
  await expect(page).toHaveURL(/\/desk\/assistant\?tab=inbox$/);
  await expect(stage).not.toHaveAttribute('data-sliding', 'true');
  await expect(listLayer).not.toHaveAttribute('inert');
  await expect(threadLayer).toHaveAttribute('inert', '');
  const listTx = await listLayer.evaluate((el) => new DOMMatrixReadOnly(getComputedStyle(el).transform).m41);
  expect(listTx).toBe(0);
  await expect(targetRow).toBeFocused();
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(savedScroll);
});

test('phone: hidden mounted thread does not mark new unread items as read', async ({ page, pc }) => {
  await seedWriters(pc, 4, 'letto');
  await page.setViewportSize(PHONE);
  await page.goto('/desk/assistant?tab=inbox');

  const listLayer = page.locator('[data-inbox-layer="list"]');
  const threadLayer = page.locator('[data-inbox-layer="thread"]');
  const targetRow = listLayer.getByRole('button', { name: /Letto 02, Aggiornamento di esempio numero 2\./ });
  await targetRow.click();
  await expect(threadLayer).not.toHaveAttribute('inert');
  await threadLayer.getByRole('button', { name: "Torna all'inbox", exact: true }).click();
  await expect(threadLayer).toHaveAttribute('inert', '');

  // Seed a fresh unread item for the writer whose thread is mounted but inert.
  const res = await pc.post(`${SERVER_URL}/__fake/inbox`, {
    data: {
      mode: 'seed',
      items: [
        {
          writer: 'letto-02',
          title: 'Nuovo messaggio',
          summary: 'Arrivato mentre la lista era visibile.',
          dedupeKey: `e2e-slide-unread-${Date.now()}`,
          createdAtMs: Date.now(),
        },
      ],
    },
  });
  expect(res.ok()).toBe(true);

  const updatedRow = listLayer.getByRole('button', { name: /Letto 02, Arrivato mentre la lista era visibile\./ });
  await expect(updatedRow).toBeVisible();
  await expect(updatedRow.getByLabel('1 non letto')).toBeVisible();
});

test('desk drawer: list and thread stay mounted, slide, restore scroll and focus, and keep hidden view out of Tab', async ({
  page,
  pc,
}) => {
  await seedWriters(pc, 16, 'pannello', true);
  await page.setViewportSize(DESK);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/desk');

  const dock = dockOf(page);
  await dock.getByRole('button', { name: /Assistente/ }).click();
  const panel = page.getByRole('complementary', { name: 'Assistente' });
  await expect(panel).toBeVisible();
  await panel.getByRole('tab', { name: /Inbox/ }).click();

  const listLayer = panel.locator('[data-inbox-layer="list"]');
  const threadLayer = panel.locator('[data-inbox-layer="thread"]');
  const scroller = listLayer.locator('.overflow-y-auto').first();
  await expect.poll(async () => scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

  const targetRow = listLayer.getByRole('button', { name: /Pannello 02, Aggiornamento di esempio numero 2\./ });
  await targetRow.scrollIntoViewIfNeeded();
  const savedScroll = await scroller.evaluate((el) => el.scrollTop);
  expect(savedScroll).toBeGreaterThan(100);

  await targetRow.click();
  await expect(listLayer).toHaveAttribute('inert', '');
  await expect(threadLayer).not.toHaveAttribute('inert');
  const backButton = threadLayer.getByRole('button', { name: "Torna all'inbox", exact: true });
  await expect(backButton).toBeFocused();

  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Tab');
    const inList = await page.evaluate(() => {
      const list = document.querySelector('[data-inbox-layer="list"]');
      return list ? list.contains(document.activeElement) : false;
    });
    expect(inList).toBe(false);
  }

  await backButton.click();
  await expect(threadLayer).toHaveAttribute('inert', '');
  await expect(listLayer).not.toHaveAttribute('inert');
  await expect(targetRow).toBeFocused();
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(savedScroll);
});

test('phone: inbox loading skeleton aligns edge-to-edge matching the loaded scroller', async ({ page }) => {
  const gate = { release: () => {} };
  const held = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  await page.routeWebSocket(/\/trpc/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      const text = typeof msg === 'string' ? msg : msg.toString('utf8');
      if (text.includes('inbox.onState')) {
        void held.then(() => ws.send(msg));
        return;
      }
      ws.send(msg);
    });
  });

  await page.setViewportSize(PHONE);
  await page.goto('/desk/assistant?tab=inbox');
  const skeleton = page.getByLabel('Caricamento inbox...');
  await expect(skeleton).toBeVisible();
  const box = (await skeleton.boundingBox())!;
  expect([box.x, box.width]).toEqual([0, PHONE.width]);
  gate.release();
});

test('phone: chat, inbox and thread paint behind the status bar, with their content below it', async ({ page, pc }) => {
  await seedWriters(pc, 1, 'top', true);
  await page.setViewportSize(PHONE);
  for (const theme of ['ink', 'paper']) {
    await page.goto('/desk/assistant');
    await page.evaluate((name) => localStorage.setItem('hub.theme', name), theme);
    await page.reload();
    // The inset of an iPhone with a notch: this browser has none.
    await page.evaluate(() => document.documentElement.style.setProperty('--spacing-phone-top', '87px'));
    const check = async (layer: string, header: string) => {
      const box = page.locator(`[data-inbox-layer="${layer}"]`);
      await expect.poll(async () => (await box.boundingBox())?.y).toBe(0);
      expect(await box.evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
      expect((await box.locator(header).first().boundingBox())?.y).toBeGreaterThanOrEqual(87);
    };
    await expect(page.getByRole('tab', { name: 'Chat' })).toBeVisible();
    await check('list', 'header');
    await page.getByRole('tab', { name: /Inbox/ }).click();
    await page.getByRole('button', { name: /Top 01/ }).click();
    await expect(page.getByRole('button', { name: "Torna all'inbox", exact: true })).toBeVisible();
    await check('thread', '.inbox-thd');
  }
});
