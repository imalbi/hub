import { useQuery } from '@tanstack/react-query';
import { Navigate, createFileRoute, useRouterState } from '@tanstack/react-router';
import { Toaster } from '../components/ui/toast-stack.tsx';
import { useIsGuest, useToken } from '../lib/auth.ts';
import { openedWithCopy } from '../lib/persist.ts';
import { useTRPC } from '../lib/trpc.ts';
import { DeckForbiddenNotice } from '../modules/devices/deck-forbidden-notice.tsx';
import { PairingScreen } from '../modules/devices/pairing-screen.tsx';
import { m } from '../paraglide/messages.js';
import { DeskShell } from '../shell/desk.tsx';
import { PageNotFound } from '../shell/page-not-found.tsx';
import { useLayout } from '../shell/use-layout.ts';
import { ThemeProvider } from '../theme/theme.tsx';

export const Route = createFileRoute('/desk')({
  component: Desk,
  notFoundComponent: PageNotFound,
});

function Desk() {
  return useIsGuest() ? <Navigate to="/ospite" replace /> : <DeskGate />;
}

function DeskGate() {
  useLayout('desk');
  const token = useToken();
  const trpc = useTRPC();
  const session = useQuery(trpc.pairing.session.queryOptions());
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  // Without a token only the server can say this is the PC, unless its own copy already does.
  if (session.isPending && !token && !openedWithCopy()) return null;

  const normalizedPath = pathname.replace(/\/$/, '');
  const isAssistantRoute = normalizedPath === '/desk/assistant';
  const isMessagesRoute = normalizedPath === '/desk/messaggi' || normalizedPath.startsWith('/desk/messaggi/');
  const isDeskOnlyRoute = isAssistantRoute || isMessagesRoute;
  const isLoopback = session.data?.kind === 'loopback';
  const isDeckDevice = session.data?.kind === 'device' && session.data.scope !== 'owner-desk';
  const isUnpaired = (!token && Boolean(session.data) && !isLoopback) || session.data?.kind === 'anonymous';

  if (isUnpaired) {
    return (
      <ThemeProvider remote={false} defaultBackdrop="plain">
        <PairingScreen variant="desk" />
        <Toaster position="bottom-center" label={m.toast_region()} dismissLabel={m.toast_dismiss()} />
      </ThemeProvider>
    );
  }
  if (isDeskOnlyRoute && isDeckDevice) {
    return (
      <ThemeProvider remote={false} defaultBackdrop="plain">
        <DeckForbiddenNotice description={isMessagesRoute ? m.messages_deck_forbidden_description() : undefined} />
        <Toaster position="bottom-center" label={m.toast_region()} dismissLabel={m.toast_dismiss()} />
      </ThemeProvider>
    );
  }
  if (isDeskOnlyRoute && session.isPending) return null;
  return <DeskShell />;
}
