import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useToken } from '../lib/auth.ts';
import { useTRPC } from '../lib/trpc.ts';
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

  if (session.isPending && !token) return null;
  if (!token && session.data && session.data.kind !== 'loopback') {
    return (
      <ThemeProvider remote={false} defaultBackdrop="plain">
        <PairingScreen variant="desk" />
      </ThemeProvider>
    );
  }
  return <DeskShell />;
}
