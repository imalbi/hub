import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useRouterState } from '@tanstack/react-router';
import { Toaster } from '../components/ui/toast-stack.tsx';
import { useToken } from '../lib/auth.ts';
import { useTRPC } from '../lib/trpc.ts';
import { DeckForbiddenNotice } from '../modules/devices/deck-forbidden-notice.tsx';
import { PairingScreen } from '../modules/devices/pairing-screen.tsx';
import { m } from '../paraglide/messages.js';
import { DeskShell } from '../shell/desk.tsx';
import { useLayout } from '../shell/use-layout.ts';
import { ThemeProvider } from '../theme/theme.tsx';

export const Route = createFileRoute('/desk')({
  component: DeskGate,
  notFoundComponent: () => <p className="col-span-12 text-body text-muted-foreground">{m.page_not_found()}</p>,
});

function DeskGate() {
  useLayout('desk');
  const token = useToken();
  const trpc = useTRPC();
  const session = useQuery(trpc.pairing.session.queryOptions());
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  if (session.isPending && !token) return null;

  const isAssistantRoute = pathname.replace(/\/$/, '') === '/desk/assistant';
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
  if (isAssistantRoute && isDeckDevice) {
    return (
      <ThemeProvider remote={false} defaultBackdrop="plain">
        <DeckForbiddenNotice />
        <Toaster position="bottom-center" label={m.toast_region()} dismissLabel={m.toast_dismiss()} />
      </ThemeProvider>
    );
  }
  if (isAssistantRoute && session.isPending) return null;
  return <DeskShell />;
}
