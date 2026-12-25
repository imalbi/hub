import { z } from 'zod';
import { createLiveHub } from '../../core/live.ts';
import { themeValuesSchema } from '../../core/theme-values.ts';
import type { Db } from '../../db/index.ts';
import { themeChoice } from '../../db/schema.ts';
import type { CaelestiaSource } from './caelestia.ts';

/** The theme the desktop bar and Hub on the PC share. `values` draws a theme the other side does not know by id. */
export const themeChoiceSchema = z.object({
  id: z.string().regex(/^[a-z\d-]{1,40}$/),
  name: z.string().trim().min(1).max(40),
  values: themeValuesSchema.optional(),
});
export type ThemeChoice = z.infer<typeof themeChoiceSchema>;

/** Null while nobody shares: the bar turns sharing on and off, a Hub page only follows. */
export function createThemeChoice(db: Db, caelestia: CaelestiaSource, intervalMs = 2000) {
  function stored(): ThemeChoice | null {
    const parsed = themeChoiceSchema.safeParse(db.select().from(themeChoice).get()?.choice);
    return parsed.success ? parsed.data : null;
  }
  // Caelestia follows the wallpaper, so its colors are read now and not when it was chosen.
  async function read(): Promise<ThemeChoice | null> {
    const choice = stored();
    if (choice?.id !== 'caelestia') return choice;
    const values = (await caelestia.read()) ?? choice.values;
    return values ? { ...choice, values } : choice;
  }
  const live = createLiveHub(read, intervalMs);
  function set(choice: ThemeChoice | null) {
    const updatedAt = new Date();
    if (choice)
      db.insert(themeChoice)
        .values({ id: 1, choice, updatedAt })
        .onConflictDoUpdate({ target: themeChoice.id, set: { choice, updatedAt } })
        .run();
    else db.delete(themeChoice).run();
    void live.notify();
  }
  return { read, set, subscribe: live.subscribe };
}
