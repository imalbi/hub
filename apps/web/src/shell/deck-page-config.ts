import { useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useIsOn } from '../lib/enabled-modules.ts';
import { moduleUIs } from '../lib/modules.ts';
import { useModuleOffline, useNodeState } from '../lib/node-state.ts';
import type { ComponentType } from 'react';
import { AudioControlTile, MicMuteTile } from '../modules/audio/deck-tile.tsx';
import { PomodoroTile } from '../modules/pomodoro/deck-tile.tsx';
import {
  HubTile,
  CommunicationTile,
  LockTile,
  MusicAppTile,
  PowerOffTile,
  PowerTile,
  RebootTile,
  SuspendTile,
} from '../modules/system/deck-tile.tsx';
import { MonitorTiles } from '../modules/system/monitor-rows.tsx';
import { allAwake } from '../modules/wake/awake.ts';
import { WakeTile } from '../modules/wake/deck-tile.tsx';

import { m } from '../paraglide/messages.js';
import { useTRPC } from '../lib/trpc.ts';
import { placeDeckTiles } from './pages.ts';

type Page = {
  id: string;
  label: () => string;
  /** At most 12: the grid is 3 columns by 4 rows and the deck never scrolls vertically. */
  tiles: ComponentType[];
  /** Below the tiles, for a page that needs more than buttons. */
  extra?: ComponentType;
  /** Opened by a module for itself: unpositioned tiles from other modules never land here. */
  own?: boolean;
};

/** The deck's pages, mirroring the desk zones, in swipe order. */
const pages: Page[] = [
  {
    id: 'desk',
    label: m.page_desk,
    tiles: [HubTile, CommunicationTile, MusicAppTile, AudioControlTile, MicMuteTile, PomodoroTile, LockTile],
  },
  {
    id: 'system',
    label: m.zone_system,
    tiles: [MonitorTiles, PowerTile, SuspendTile, RebootTile, PowerOffTile],
  },
];

// Sistema's holds start their own row and stay last (board D1): module tiles go before them.
const holds: ComponentType[] = [SuspendTile, RebootTile, PowerOffTile];

// The module each tile belongs to, so a module that is off takes its tiles off the deck.
const tileOwner = new Map<ComponentType, string>([
  ...[AudioControlTile, MicMuteTile].map((tile) => [tile, 'audio'] as const),
  [PomodoroTile, 'pomodoro'],
  [WakeTile, 'wake'],
  ...[
    HubTile,
    CommunicationTile,
    LockTile,
    MonitorTiles,
    MusicAppTile,
    PowerOffTile,
    PowerTile,
    RebootTile,
    SuspendTile,
  ].map((tile) => [tile, 'system'] as const),
]);

for (const module of moduleUIs) {
  for (const tile of module.deck?.tiles ?? []) tileOwner.set(tile, module.name);
}

const tileIds = new Map<ComponentType, string>([
  [HubTile, 'system:hub'],
  [CommunicationTile, 'system:communication'],
  [MusicAppTile, 'system:music'],
  [AudioControlTile, 'audio:output'],
  [MicMuteTile, 'audio:microphone'],
  [PomodoroTile, 'pomodoro:timer'],
  [LockTile, 'system:lock'],
  [WakeTile, 'wake:send'],
  [MonitorTiles, 'system:monitors'],
  [PowerTile, 'system:power'],
  [SuspendTile, 'system:suspend'],
  [RebootTile, 'system:reboot'],
  [PowerOffTile, 'system:off'],
]);
const tileLabels = new Map<ComponentType, () => string>([
  [HubTile, m.system_hub],
  [CommunicationTile, m.system_communication],
  [MusicAppTile, m.system_music_app],
  [AudioControlTile, m.audio_control],
  [MicMuteTile, m.audio_microphone],
  [PomodoroTile, m.pomodoro_title],
  [LockTile, m.system_lock],
  [WakeTile, m.wake_title],
  [MonitorTiles, m.deck_monitors],
  [PowerTile, m.power_title],
  [SuspendTile, m.system_suspend],
  [RebootTile, m.system_reboot],
  [PowerOffTile, m.system_power_off],
]);
for (const module of moduleUIs) {
  module.deck?.tiles.forEach((Tile, index) => {
    tileIds.set(Tile, `${module.name}:${module.deck?.id}:${index}`);
    tileLabels.set(Tile, module.deck?.label ?? (() => module.name));
  });
}

/**
 * The deck's pages with only the tiles that can be pressed: those of modules that are off, or that run on a PC that is
 * off, are left out. A page left with nothing to show is dropped.
 */
export function useDeckPages() {
  const isOn = useIsOn();
  const trpc = useTRPC();
  // Only these run on the PC alone. The PC also reports modules the server runs itself, such as `wake`: those stay.
  const pcOff: Record<string, boolean> = { audio: useModuleOffline('audio'), system: useModuleOffline('system') };
  const isShown = (name: string) => isOn(name) && !pcOff[name];
  const monitors = useSubscription(
    trpc.system.onMonitors.subscriptionOptions(undefined, { enabled: isShown('system') }),
  );
  const wakeTargets = useQuery(trpc.wake.targets.queryOptions(undefined, { enabled: isOn('wake') }));
  const hasWakeTargets = (wakeTargets.data?.length ?? 0) > 0;
  // The tile sends to the first target only.
  const wakeAwake = allAwake(wakeTargets.data?.slice(0, 1) ?? [], useNodeState());
  let result = pages.map((page) => ({ ...page, tiles: [...page.tiles] }));
  // Insert from the end so earlier slots cannot shift another module's base position.
  for (const module of moduleUIs.toSorted((a, b) => (b.deck?.at ?? 0) - (a.deck?.at ?? 0))) {
    const { deck } = module;
    if (!deck || !isOn(module.name) || deck.at === undefined) continue;
    const target = result.find((page) => page.id === deck.page);
    if (target) target.tiles.splice(deck.at, 0, ...deck.tiles);
    else result.push({ ...deck, own: true });
  }
  if (hasWakeTargets && !wakeAwake && isOn('wake')) {
    result.find((page) => page.id === 'desk')?.tiles.push(WakeTile);
  }
  let counted: (Page & { count: number; tail?: number })[] = result.map((page) => {
    const tiles = page.tiles.filter((tile) => isShown(tileOwner.get(tile) ?? ''));
    return {
      ...page,
      tiles,
      tail: tiles.filter((tile) => holds.includes(tile)).length,
      count: tiles.reduce((count, tile) => count + (tile === MonitorTiles ? (monitors.data?.length ?? 0) : 1), 0),
    };
  });
  for (const module of moduleUIs) {
    if (module.deck && module.deck.at === undefined && isOn(module.name)) {
      counted = placeDeckTiles(counted, module.deck);
    }
  }
  return (
    counted
      // Sistema also holds the theme and the tile order, which work with the PC off.
      .filter((page) => page.tiles.length > 0 || page.extra || (page.id === 'system' && isOn('system')))
      .map((page) => ({
        ...page,
        tiles: page.tiles.map((Tile) => ({
          Tile,
          id: tileIds.get(Tile) ?? 'unknown',
          label: tileLabels.get(Tile) ?? page.label,
          count: Tile === MonitorTiles ? (monitors.data?.length ?? 0) : 1,
          locked: Tile === MonitorTiles,
        })),
      }))
  );
}
