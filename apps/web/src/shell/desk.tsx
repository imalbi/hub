import { Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useEffect, useRef, useState } from 'react';
import { ThemeProvider } from '../theme/theme.tsx';
import { useZones, zoneAt } from './zones.ts';
import { m } from '../paraglide/messages.js';
import { DeskAssistantPanel } from './assistant-panel.tsx';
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
import { useNarrow } from '../lib/use-narrow.ts';
import { NoteCapture } from '../modules/notes/capture.tsx';
import { openCapture } from '../modules/notes/store.ts';
import { Toaster } from '../components/ui/toast-stack.tsx';

/** The desk frame: theme, backdrop, rail (zones, status), dock (palette, voice, live activities, media), keys 1-9, N for a post-it and the zone grid the child routes render into. */
export function DeskShell() {
  const [island, setIsland] = useState<HTMLDivElement | null>(null);
  const [hasIsland, setHasIsland] = useState(false);
  const [mediaSlot, setMediaSlot] = useState<HTMLElement | null>(null);
  const [dockClearance, setDockClearance] = useState<number | undefined>(undefined);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const assistantChipRef = useRef<HTMLButtonElement>(null);
  const zones = useZones();
  const narrow = useNarrow();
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

  function openAssistant() {
    setAssistantOpen(true);
  }

  function closeAssistant() {
    setAssistantOpen(false);
    requestAnimationFrame(() => assistantChipRef.current?.focus({ preventScroll: true }));
  }

  function toggleAssistant() {
    if (assistantOpen) closeAssistant();
    else openAssistant();
  }
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
        return;
      if (
        event.target instanceof Element &&
        event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
      )
        return;
      // N opens the post-it card from any desk page, unless a dialog (the palette, a card already open) is on screen.
      if (notesOn && event.key.toLowerCase() === 'n' && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        openCapture();
        return;
      }
      const zone = /^[1-9]$/.test(event.key) ? zones[Number(event.key) - 1] : undefined;
      if (zone) {
        event.preventDefault();
        void navigate({ to: zone.path, params: zone.params });
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate, notesOn, zones]);
  const onAssistantPage = location.pathname.replace(/\/$/, '') === '/desk/assistant';
  return (
    <RecordSourcesContext.Provider value={recordSources}>
      <ThemeProvider remote>
        <MediaProvider>
          <AssistantStateProvider assistantOpen={assistantOpen}>
            <SpecialistThreadProvider>
              <MediaDockSlot value={mediaSlot}>
                <RestartScreen />
                {!assistantOpen && !onAssistantPage && <AgentConfirmation />}
                {notesOn && <NoteCapture />}
                <Toaster
                  position="bottom-center"
                  label={m.toast_region()}
                  dismissLabel={m.toast_dismiss()}
                  bottomOffset={narrow ? 98 : dockClearance}
                  className={
                    narrow
                      ? 'desk-dock-anchor inset-x-md justify-center'
                      : `desk-dock-anchor left-desk-inset justify-center ${
                          assistantOpen ? 'right-dock-assistant-right' : 'right-xl'
                        }`
                  }
                />
                <DeskBackdrop media={location.pathname === '/desk/media'} />
                {!narrow && <DeskRail pathname={location.pathname} />}
                {!narrow && (
                  <DeskDock
                    mediaSlot={mediaSlot}
                    onMediaSlot={setMediaSlot}
                    onClearance={setDockClearance}
                    assistantOpen={assistantOpen}
                    assistantUnreadCount={inboxUnreadCount}
                    onToggleAssistant={toggleAssistant}
                    onOpenAssistant={openAssistant}
                    assistantChipRef={assistantChipRef}
                  />
                )}
                {!narrow && assistantOpen && (
                  <DeskAssistantPanel
                    onClose={closeAssistant}
                    inboxItems={inboxItems}
                    inboxUnreadCount={inboxUnreadCount}
                    inboxUnreadByWriter={inboxState.data?.unreadByWriter}
                    inboxLoading={inboxState.data === undefined}
                    inboxSpecialists={inboxSpecialists}
                  />
                )}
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
                      <IslandContext value={{ island, setHasIsland }}>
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
