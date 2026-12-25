import { m } from '../paraglide/messages.js';
import { useTheme } from './theme.tsx';
import { barThemeId, builtInThemes, caelestiaId, customId } from './themes.ts';

/** The themes a phone can choose from, without the editor (that is on the desk). */
export function useThemeOptions(): { id: string; label: string }[] {
  const { theme, shared, custom, caelestiaStatus } = useTheme();
  return [
    ...builtInThemes.map((item) => ({ id: item.id, label: item.label() })),
    ...(caelestiaStatus === 'ok' ? [{ id: caelestiaId, label: m.theme_caelestia() }] : []),
    ...(custom ?? []).map((item) => ({ id: customId(item.id), label: item.name })),
    ...(shared && theme === barThemeId ? [{ id: barThemeId, label: shared.name }] : []),
  ];
}
