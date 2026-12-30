import { useMutation, useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { contrastFailures } from './contrast.ts';
import {
  barThemeId,
  builtInThemes,
  caelestiaId,
  customId,
  themeCss,
  type CustomTheme,
  type ThemeChoice,
  type ThemeValues,
} from './themes.ts';

const storageKey = 'hub.theme';
const builtInModes: ReadonlyMap<string, ThemeValues['mode']> = new Map(
  builtInThemes.map((theme) => [theme.id, theme.mode]),
);

function readStored() {
  try {
    return localStorage.getItem(storageKey) ?? 'ink';
  } catch {
    return 'ink';
  }
}

const sharedKey = 'hub.theme-shared';

/** The shared theme as last seen, so a reload does not flash the page's own theme before the PC answers. */
function readShared(): ThemeChoice | null {
  try {
    return JSON.parse(localStorage.getItem(sharedKey) ?? 'null');
  } catch {
    return null;
  }
}

function storeShared(choice: ThemeChoice | null) {
  try {
    if (choice) localStorage.setItem(sharedKey, JSON.stringify(choice));
    else localStorage.removeItem(sharedKey);
  } catch {
    /* Without storage the theme arrives a moment later. */
  }
}

export const radii = ['soft', 'standard', 'sharp'] as const;
export const backdrops = ['plain', 'glow', 'cover'] as const;
export type Radius = (typeof radii)[number];
export type Backdrop = (typeof backdrops)[number];

function readDeviceSetting<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    return allowed.find((option) => option === localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

/** One setting kept per device in localStorage, and mirrored on <html> as `data-<name>` for index.css. */
function useDeviceSetting<T extends string>(name: string, allowed: readonly T[], fallback: T) {
  const key = `hub.${name}`;
  const [value, update] = useState<T>(() => readDeviceSetting(key, allowed, fallback));
  useLayoutEffect(() => {
    document.documentElement.dataset[name] = value;
  }, [name, value]);
  function set(next: T) {
    update(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      /* The current view still changes when storage is unavailable. */
    }
  }
  return [value, set] as const;
}

/** Why the Caelestia theme is not shown as itself: the desktop has no scheme, or its text would not read. */
export type CaelestiaStatus = 'ok' | 'missing' | 'low-contrast';

type ThemeContextValue = {
  /** The chosen theme id (built-in, `caelestia`, `custom-<id>` or `bar`), stored per device unless it is shared. */
  theme: string;
  /** `saved` is a custom theme just written, which the list may not hold yet. */
  setTheme: (id: string, saved?: { name: string; values: ThemeValues }) => void;
  /** Set on the PC while its bar and Hub change theme together. */
  shared: ThemeChoice | null;
  /** Shows a theme on the whole page until cleared, without choosing it. */
  setPreview: (id: string | null) => void;
  /** A theme being edited, drawn as `draft` so the editor and its preview update live. */
  setDraft: (values: ThemeValues | null) => void;
  /** Corner scale of surfaces and panels, per device. Pills stay pills. */
  radius: Radius;
  setRadius: (radius: Radius) => void;
  /** Frosted glass on the rail, the player and the activity ball, or plain surfaces. */
  glass: boolean;
  setGlass: (glass: boolean) => void;
  /** What sits behind every page: a flat color, the theme's glow, or the blurred cover of what plays. */
  backdrop: Backdrop;
  setBackdrop: (backdrop: Backdrop) => void;
  custom: CustomTheme[] | undefined;
  caelestia: ThemeValues | null | undefined;
  caelestiaStatus: CaelestiaStatus;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

/**
 * Applies the chosen theme to `<html>` and draws the themes held as data (Caelestia, custom, the draft) into one style
 * element. `remote` is false on an unpaired deck, which cannot read themes from the server and gets the built-in ones.
 */
export function ThemeProvider({
  remote,
  children,
  defaultBackdrop = 'glow',
}: {
  remote: boolean;
  children: ReactNode;
  defaultBackdrop?: Backdrop;
}) {
  const trpc = useTRPC();
  const [own, updateOwn] = useState(readStored);
  const [lastShared, updateShared] = useState(readShared);
  const [preview, setPreview] = useState<string | null>(null);
  const [draft, setDraft] = useState<ThemeValues | null>(null);
  const [radius, setRadius] = useDeviceSetting('radius', radii, 'standard');
  const [glassSetting, setGlassSetting] = useDeviceSetting('glass', ['on', 'off'], 'on');
  const [backdrop, setBackdrop] = useDeviceSetting('backdrop', backdrops, defaultBackdrop);
  const custom = useSubscription(trpc.theme.onList.subscriptionOptions(undefined, { enabled: remote })).data;
  const caelestia = useSubscription(trpc.theme.onCaelestia.subscriptionOptions(undefined, { enabled: remote })).data;
  // The bar is on the PC: its own pages follow the shared theme, a phone or another computer keeps its own.
  const session = useQuery(trpc.pairing.session.queryOptions(undefined, { enabled: remote, retryOnMount: false }));
  const onPc = session.data?.kind === 'loopback' || (session.data?.kind === 'device' && session.data.pcAccess);
  function applyShared(choice: ThemeChoice | null) {
    updateShared(choice);
    storeShared(choice);
  }
  useSubscription(trpc.theme.onChoice.subscriptionOptions(undefined, { enabled: onPc, onData: applyShared }));
  const choose = useMutation(trpc.theme.choose.mutationOptions());
  const shared = remote && (onPc || !session.data) ? lastShared : null;
  const caelestiaStatus: CaelestiaStatus = !caelestia
    ? 'missing'
    : contrastFailures(caelestia.colors).some(({ text, on }) => text === 'foreground' && on === 'background')
      ? 'low-contrast'
      : 'ok';

  const known = (id: string) =>
    builtInModes.has(id) || id === caelestiaId || custom?.some((item) => customId(item.id) === id);
  const theme = shared ? (known(shared.id) ? shared.id : barThemeId) : own;

  // What actually lands on <html>: a theme that cannot be drawn falls back to a fixed one of the same mode.
  function resolve(id: string) {
    if (builtInModes.has(id) || id === 'draft') return id;
    if (id === barThemeId) return shared?.values ? id : 'ink';
    if (id === caelestiaId) {
      if (caelestiaStatus === 'ok') return id;
      return caelestia?.mode === 'light' ? 'paper' : 'ink';
    }
    // Until the list arrives a custom id is kept, so a reload does not flash the default theme.
    if (custom === undefined && id.startsWith('custom-')) return id;
    return custom?.some((item) => customId(item.id) === id) ? id : 'ink';
  }

  const applied = resolve(preview ?? theme);
  const mode: ThemeValues['mode'] =
    builtInModes.get(applied) ??
    (applied === 'draft'
      ? draft?.mode
      : applied === barThemeId
        ? shared?.values?.mode
        : applied === caelestiaId
          ? caelestia?.mode
          : custom?.find((item) => customId(item.id) === applied)?.values.mode) ??
    'dark';
  useLayoutEffect(() => {
    // The colors glide to the new theme by themselves (registered properties in index.css), so this is a plain switch.
    document.documentElement.dataset.theme = applied;
    document.documentElement.dataset.themeMode = mode;
  }, [applied, mode]);
  useLayoutEffect(
    () => () => {
      document.documentElement.dataset.theme = 'ink';
      document.documentElement.dataset.themeMode = 'dark';
    },
    [],
  );

  function setTheme(id: string, saved?: { name: string; values: ThemeValues }) {
    if (id === barThemeId) return;
    if (shared) {
      const item = saved ?? custom?.find((entry) => customId(entry.id) === id);
      const next: ThemeChoice = {
        id,
        name: builtInThemes.find((entry) => entry.id === id)?.label() ?? item?.name ?? m.theme_caelestia(),
        values: id === caelestiaId ? (caelestia ?? undefined) : item?.values,
      };
      applyShared(next);
      choose.mutate({ choice: next });
    }
    updateOwn(id);
    try {
      localStorage.setItem(storageKey, id);
    } catch {
      /* The current view can still switch when storage is unavailable. */
    }
  }

  const css = [
    caelestia && caelestiaStatus === 'ok' ? themeCss(caelestiaId, caelestia) : '',
    ...(custom ?? []).map((item) => themeCss(customId(item.id), item.values)),
    draft ? themeCss('draft', draft) : '',
    shared?.values ? themeCss(barThemeId, shared.values) : '',
  ].join('\n');

  return (
    <ThemeContext.Provider
      value={{
        theme,
        setTheme,
        shared,
        setPreview,
        setDraft,
        radius,
        setRadius,
        glass: glassSetting === 'on',
        setGlass: (on) => setGlassSetting(on ? 'on' : 'off'),
        backdrop,
        setBackdrop,
        custom,
        caelestia,
        caelestiaStatus,
      }}
    >
      {/* Only validated hex colors reach this text (see `themeCss`). */}
      <style>{css}</style>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('ThemeProvider is missing');
  return context;
}
