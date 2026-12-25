import { Suspense } from 'react';
import { Navigate, createFileRoute } from '@tanstack/react-router';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { Toaster } from '../components/ui/toast-stack.tsx';
import { useIsGuest, useToken } from '../lib/auth.ts';
import { moduleUIs } from '../lib/modules.ts';
import { PairingScreen } from '../modules/devices/pairing-screen.tsx';
import { m } from '../paraglide/messages.js';
import { DeckFrame } from '../shell/deck-frame.tsx';
import { useLayout } from '../shell/use-layout.ts';
import { ThemeProvider } from '../theme/theme.tsx';

export const Route = createFileRoute('/ospite')({ component: Guest });

const GuestPage = moduleUIs.find((ui) => ui.guestPage)?.guestPage;

/** The only page of Hub for a guest. A device of the owner's that lands here goes back to its own. */
function Guest() {
  useLayout('deck');
  const token = useToken();
  const guest = useIsGuest();
  if (token && !guest) return <Navigate to="/desk" replace />;
  return (
    <ThemeProvider remote={false} defaultBackdrop="plain">
      {!guest ? (
        <PairingScreen variant="guest" />
      ) : (
        <DeckFrame>
          {GuestPage ? (
            <Suspense fallback={null}>
              <GuestPage />
            </Suspense>
          ) : (
            <EmptyState scene="inbox" title={m.guest_nothing()} />
          )}
        </DeckFrame>
      )}
      <Toaster position="bottom-center" label={m.toast_region()} dismissLabel={m.toast_dismiss()} />
    </ThemeProvider>
  );
}
