import { Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { MotionConfig } from 'motion/react';
import { useState } from 'react';
import { useHotkey, useHotkeys, type HotkeySequence } from '@tanstack/react-hotkeys';
import { ThemeProvider } from '../theme/theme.tsx';
import { useZones, zoneAt, zones as allZones } from './zones.ts';
import { zoneLetters } from './zone-sections.ts';
import { ShortcutsSheet } from './shortcuts-sheet.tsx';
import { shortcutGroups } from '../lib/shortcut-groups.ts';
import { m } from '../paraglide/messages.js';
import { DeskAssistantPanel } from './assistant-panel.tsx';
import { useAssistantDrop } from './use-assistant-drop.tsx';
import { AssistantStateProvider } from './assistant-state.tsx';
import { SpecialistThreadProvider } from './specialist-thread-state.tsx';
import { DeskRail } from './rail.tsx';
import { MediaProvider } from '../modules/media/media-provider.tsx';
import { DeskBackdrop } from './backdrop.tsx';
import { DeskDock } from './dock.tsx';
import { IslandContext } from './island-context.ts';
import { MediaDockSlot } from './media-dock-slot.tsx';
import { PhonePill } from './phone-pill.tsx';
import { RestartScreen } from '../settings/restart-screen.tsx';
import { AgentConfirmation } from './agent-confirmation.tsx';
import { FallbackBanner } from './fallback-banner.tsx';
import { useIsOn, useLiveModuleUIs } from '../lib/enabled-modules.ts';
import { RecordSourcesContext, useBriefRecordSource } from '../lib/record-sources.ts';
import { useTRPC } from '../lib/trpc.ts';
import { isDialogOpen } from '../lib/typing-target.ts';
import { useNarrow } from '../lib/use-narrow.ts';
import { NoteCapture } from '../modules/notes/capture.tsx';
import { openCapture } from '../modules/notes/store.ts';
import { Toaster } from '../components/ui/toast-stack.tsx';

const DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

/** The desk frame: theme, backdrop, rail (zones, status), dock (palette, voice, live activities, media), the shortcuts and the zone grid the child routes render into. */
export function DeskShell() {
  const [island, setIsland] = useState<HTMLDivElement | null>(null);
  const [hasIsland, setHasIsland] = useState(false);
  const [mediaSlot, setMediaSlot] = useState<HTMLElement | null>(null);
  const [dockClearance, setDockClearance] = useState<number | undefined>(undefined);
  const narrow = useNarrow();
  const drop = useAssistantDrop(narrow);
  const zones = useZones();
  const location = useLocation();
  const navigate = useNavigate();
  const active = zoneAt(location.pathname, zones);
  const notesOn = useIsOn()('notes');
  const liveModules = useLiveModuleUIs();
  const trpc = useTRPC();
  const enabled = useQuery(trpc.modules.enabled.queryOptions()).data;
  const inboxState = useSubscription(trpc.inbox.onState.subscriptionOptions());
  const inboxUnreadCount = inboxState.data?.unreadCount ?? 0;
  const inboxItems = inboxState.data?.items ?? [];
  const inboxSpecialists = inboxState.data?.specialists ?? [];
  const briefRecord = useBriefRecordSource();
  const recordSources = enabled ? [...liveModules.flatMap((ui) => [ui.records ?? []].flat()), briefRecord] : [];
  // Keys 1-9 and "V" then a letter go to a zone; N opens the post-it card. Never under a dialog.
  const goto = (event: KeyboardEvent, zone: (typeof zones)[number]) => {
    if (event.repeat || isDialogOpen()) return;
    event.preventDefault();
    void navigate({ to: zone.path, params: zone.params });
  };
  const everywhere = shortcutGroups.everywhere();
  useHotkey(
    'N',
    (event) => {
      if (event.repeat || isDialogOpen()) return;
      event.preventDefault();
      openCapture();
    },
    { enabled: notesOn, meta: { name: m.shortcut_note(), group: everywhere } },
  );
  const letters = zoneLetters(allZones.map((zone) => zone.label()));
  useHotkeys(
    zones.flatMap((zone) => {
      const meta = { name: zone.label(), group: everywhere };
      const digit = DIGITS[zones.indexOf(zone)];
      const letter = letters[allZones.findIndex((other) => other.id === zone.id)];
      const callback = (event: KeyboardEvent) => goto(event, zone);
      return [
        ...(digit ? [{ hotkey: digit, callback, options: { meta } }] : []),
        ...(letter ? [{ hotkey: ['V', letter] satisfies HotkeySequence, callback, options: { meta } }] : []),
      ];
    }),
  );
  const onAssistantPage = location.pathname.replace(/\/$/, '') === '/desk/assistant';
  return (
    <RecordSourcesContext.Provider value={recordSources}>
      <ThemeProvider remote>
        <MediaProvider>
          <AssistantStateProvider assistantOpen={drop.open} onOpenPanel={drop.openAssistant}>
            <SpecialistThreadProvider>
              <MediaDockSlot value={mediaSlot}>
                <RestartScreen />
                {!drop.open && !onAssistantPage && <AgentConfirmation />}
                {notesOn && <NoteCapture />}
                {!narrow && <ShortcutsSheet />}
                <Toaster
                  position="bottom-center"
                  label={m.toast_region()}
                  dismissLabel={m.toast_dismiss()}
                  bottomOffset={narrow ? 98 : dockClearance}
                  className={narrow ? 'inset-x-md justify-center' : 'right-xl left-desk-inset justify-center'}
                />
                <DeskBackdrop media={location.pathname === '/desk/media'} />
                {!narrow && <DeskRail pathname={location.pathname} />}
                {!narrow && (
                  <>
                    {drop.layer}
                    <DeskDock
                      mediaSlot={mediaSlot}
                      onMediaSlot={setMediaSlot}
                      onClearance={setDockClearance}
                      assistantOpen={drop.open}
                      assistantUnreadCount={inboxUnreadCount}
                      onToggleAssistant={drop.toggleAssistant}
                      onOpenAssistant={drop.openAssistant}
                      assistantChipRef={drop.chipRef}
                    />
                  </>
                )}
                <MotionConfig reducedMotion="user">
                  {!narrow && drop.phase !== 'closed' && (
                    <DeskAssistantPanel
                      key="desk-assistant-panel"
                      panelRef={drop.panelRef}
                      bottomOffset={dockClearance}
                      openSettled={drop.settled}
                      contentReady={drop.contentReady}
                      onClose={drop.closeAssistant}
                      inboxItems={inboxItems}
                      inboxUnreadCount={inboxUnreadCount}
                      inboxUnreadByWriter={inboxState.data?.unreadByWriter}
                      inboxLoading={inboxState.data === undefined}
                      inboxSpecialists={inboxSpecialists}
                    />
                  )}
                </MotionConfig>
                {narrow && <PhonePill inboxUnreadCount={inboxUnreadCount} inboxSpecialists={inboxSpecialists} />}
                <main
                  className={
                    narrow
                      ? 'desk-main flex h-dvh flex-col overflow-hidden'
                      : 'desk-main flex h-dvh flex-col overflow-hidden pt-xl pl-desk-inset'
                  }
                >
                  {!narrow && <h1 className="sr-only">{active?.label() ?? m.desk_title()}</h1>}
                  <FallbackBanner />
                  {/* `relative`: the containing block of absolutely placed sr-only nodes, or they stretch the document past the scroller. */}
                  <div className={`relative min-h-0 flex-1 overflow-hidden ${narrow ? '' : 'pr-xl'}`}>
                    <div className="desk-main-grid relative grid h-full grid-cols-12 items-start gap-lg">
                      <div
                        hidden={!hasIsland || narrow}
                        className="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center"
                      >
                        <div
                          ref={setIsland}
                          data-page-island
                          className="desk-glass desk-island pointer-events-auto flex items-center gap-md rounded-full border p-xs"
                        />
                      </div>
                      <IslandContext value={{ island, setHasIsland, title: active?.label() }}>
                        <Outlet />
                      </IslandContext>
                    </div>
                  </div>
                </main>
              </MediaDockSlot>
            </SpecialistThreadProvider>
          </AssistantStateProvider>
        </MediaProvider>
      </ThemeProvider>
    </RecordSourcesContext.Provider>
  );
}
