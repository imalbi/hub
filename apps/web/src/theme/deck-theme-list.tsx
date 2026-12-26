import { m } from '../paraglide/messages.js';
import { useTheme } from './theme.tsx';
import { useThemeOptions } from './use-theme-options.ts';

/** The phone's theme choice in one line: a native select (the iOS picker), no editor (that is on the desk). */
export function DeckThemeList() {
  const { theme, setTheme } = useTheme();
  const options = useThemeOptions();
  return (
    <label className="flex min-h-touch items-center justify-between gap-md text-label">
      {m.theme_title()}
      {/* raw-field: the deck is an old iPhone, its native picker is better there */}
      <select
        value={theme}
        onChange={(event) => setTheme(event.target.value)}
        className="min-h-touch rounded-full border border-border bg-surface px-md text-label text-foreground"
      >
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
