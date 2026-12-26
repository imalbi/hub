import { Dialog } from '../components/ui/dialog.tsx';
import { m } from '../paraglide/messages.js';
import { DeckThemeList } from './deck-theme-list.tsx';
import { backdrops, radii, useTheme, type Backdrop, type Radius } from './theme.tsx';

const radiusLabels: Record<Radius, () => string> = {
  soft: m.theme_radius_soft,
  standard: m.theme_radius_standard,
  sharp: m.theme_radius_sharp,
};
const backdropLabels: Record<Backdrop, () => string> = {
  plain: m.theme_backdrop_plain,
  glow: m.theme_backdrop_glow,
  cover: m.theme_backdrop_cover,
};
const selectClass = 'min-h-touch rounded-full border border-border bg-surface px-md text-label text-foreground';

export function DeckAppearance() {
  const { radius, setRadius, glass, setGlass, backdrop, setBackdrop } = useTheme();
  return (
    <Dialog
      title={m.deck_appearance()}
      description={m.deck_local_note()}
      closeLabel={m.deck_close()}
      size="sm"
      trigger={
        <button type="button" className={selectClass}>
          {m.deck_appearance()}
        </button>
      }
    >
      <div className="flex flex-col gap-md">
        <DeckThemeList />
        <label className="flex min-h-touch items-center justify-between gap-md text-label">
          {m.theme_radius()}
          {/* raw-field: the deck is an old iPhone, its native picker is better there */}
          <select
            className={selectClass}
            value={radius}
            onChange={(event) => {
              const value = radii.find((item) => item === event.target.value);
              if (value) setRadius(value);
            }}
          >
            {radii.map((value) => (
              <option key={value} value={value}>
                {radiusLabels[value]()}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-h-touch items-center justify-between gap-md text-label">
          {m.theme_glass()}
          <input
            type="checkbox"
            checked={glass}
            onChange={(event) => setGlass(event.target.checked)}
            className="size-touch accent-primary"
          />
        </label>
        <label className="flex min-h-touch items-center justify-between gap-md text-label">
          {m.theme_backdrop()}
          {/* raw-field: the deck is an old iPhone, its native picker is better there */}
          <select
            className={selectClass}
            value={backdrop}
            onChange={(event) => {
              const value = backdrops.find((item) => item === event.target.value);
              if (value) setBackdrop(value);
            }}
          >
            {backdrops.map((value) => (
              <option key={value} value={value}>
                {backdropLabels[value]()}
              </option>
            ))}
          </select>
        </label>
      </div>
    </Dialog>
  );
}
