import type { Locator } from '@playwright/test';

/** Sets a DayField by typing the day into its picker. */
export async function pickDay(scope: Locator, label: string, day: string) {
  await scope.getByRole('button', { name: `${label}: ` }).click();
  const typed = scope.getByRole('textbox', { name: 'Oppure scrivi un giorno' });
  await typed.fill(day);
  await typed.press('Enter');
}
