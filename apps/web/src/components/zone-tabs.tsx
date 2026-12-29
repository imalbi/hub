import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { activeTab, tabParam } from '../lib/zone-search.ts';
import { m } from '../paraglide/messages.js';
import { TabBarHide, TabBarRowSlot, TabBarSlot } from '../shell/header-slot.tsx';
import { useSlotContent } from '../shell/media-dock-slot.tsx';
import { PageSurface } from '../shell/page-surface.tsx';
import { PhoneZoneTitle } from '../shell/phone-zone-title.tsx';
import { LiquidTabs } from './ui/liquid-tabs.tsx';
import { Crossfade } from './ui/crossfade.tsx';

export type ZoneTab = { id: string; label: string; count?: number; content: ReactNode };

/**
 * The tabs of a zone page. The chosen tab lives in the URL (`?tab=`, see `lib/zone-search.ts`; the route needs
 * `validateSearch: zoneSearch`), so a reload or a link keeps it; a click replaces the history entry. The first tab is the
 * default and a page with one tab shows no bar at all.
 */
export function ZoneTabs({
  tabs,
  always = false,
  fill = false,
  float = false,
  reserveIsland = false,
  dayLine,
}: {
  tabs: ZoneTab[];
  always?: boolean;
  fill?: boolean;
  float?: boolean;
  reserveIsland?: boolean;
  dayLine?: ReactNode;
}) {
  const id = useId();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [row, setRow] = useState<HTMLElement | null>(null);
  const hasRow = useSlotContent(row);
  const hasSlot = useSlotContent(slot);
  const [hidden, setHidden] = useState(false);
  const pendingFocus = useRef<string | null>(null);
  const navigate = useNavigate();
  const { tab } = useSearch({ strict: false });
  const ids = tabs.map((entry) => entry.id);
  const active = tabs.find((entry) => entry.id === activeTab(ids, typeof tab === 'string' ? tab : undefined));
  useLayoutEffect(() => {
    if (pendingFocus.current !== active?.id) return;
    document.getElementById(`${id}-tab-${pendingFocus.current}`)?.focus();
    pendingFocus.current = null;
  }, [active?.id, id]);
  if (!active) return null;
  // No tabs: the island holds only the slot, and shows once the page puts controls in it (TabBarActions).
  if (tabs.length === 1 && !always)
    return (
      <PageSurface
        fill={fill}
        float={float}
        dayLine={dayLine}
        island={
          <div
            ref={setSlot}
            className="flex min-w-0 flex-1 items-center gap-sm motion-safe:[&>*]:animate-controls-in"
          />
        }
        islandEmpty={!hasSlot}
        reserveIsland={reserveIsland}
        barVisible={hasRow}
        bar={<div ref={setRow} className="empty:hidden" />}
      >
        <TabBarSlot value={slot}>
          <TabBarRowSlot value={row}>{active.content}</TabBarRowSlot>
        </TabBarSlot>
      </PageSurface>
    );
  return (
    <PageSurface
      fill={fill}
      float={float}
      dayLine={dayLine}
      scrollKey={active.id}
      role="tabpanel"
      id={`${id}-panel`}
      aria-labelledby={`${id}-tab-${active.id}`}
      island={
        <>
          <PhoneZoneTitle />
          <LiquidTabs
            id={id}
            label={m.zone_tabs()}
            size="md"
            tabs={tabs.map(({ id: value, label, count }) => ({
              value,
              label,
              count,
              id: `${id}-tab-${value}`,
              panelId: `${id}-panel`,
            }))}
            value={active.id}
            onValueChange={(next) => {
              pendingFocus.current = document.activeElement?.getAttribute('role') === 'tab' ? next : null;
              void navigate({
                to: '.',
                search: (previous: Record<string, unknown>) => ({ ...previous, tab: tabParam(ids, next) }),
                replace: true,
              });
            }}
          />
          {/* A page's own controls come in with its content; `backwards` leaves a disabled control its own opacity. */}
          <div
            ref={setSlot}
            className="ml-auto flex min-w-0 flex-1 items-center gap-sm empty:hidden motion-safe:[&>*]:animate-controls-in"
          />
        </>
      }
      islandEmpty={hidden}
      barVisible={hasRow}
      bar={<div ref={setRow} className="empty:hidden" />}
    >
      <TabBarSlot value={slot}>
        <TabBarRowSlot value={row}>
          <TabBarHide value={setHidden}>
            <Crossfade subject={active.id} className="min-h-0 flex-1">
              {active.content}
            </Crossfade>
          </TabBarHide>
        </TabBarRowSlot>
      </TabBarSlot>
    </PageSurface>
  );
}
