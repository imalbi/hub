import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DesktopIcon, DeviceMobileIcon } from '@phosphor-icons/react';
import { Panel } from '../../components/panel.tsx';
import { m } from '../../paraglide/messages.js';
import { useTRPC } from '../../lib/trpc.ts';
import { Bone } from '../../components/ui/loading-skeleton.tsx';
import { EmptyState } from '../../components/ui/empty-state.tsx';
import { RegistryButton } from '../../components/registry-button.tsx';
import { HoldButton } from '../../components/hold-button.tsx';
import { Switch } from '../../components/ui/switch.tsx';
import { useNow } from '../../lib/use-now.ts';
import { QrSection } from './qr-section.tsx';
import { AgentsSection } from './agents-section.tsx';
import { lastSeen } from '../../lib/last-seen.ts';
import { formatPeerError } from '../../lib/peer-error.ts';
import { ServicesPanel } from './services-panel.tsx';

export function usePairing() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const createCode = useMutation(trpc.pairing.createCode.mutationOptions({ meta: { inlineError: true } }));
  // Ticks on the code's own seconds while one is shown, on the clock's otherwise (for "last seen").
  const now = useNow(createCode.data?.expiresAt ?? 'clock');
  const remaining = createCode.data ? Math.max(0, Math.ceil((createCode.data.expiresAt - now) / 1000)) : 0;
  // The list changes only when someone pairs, so it polls while a code is on screen; lastSeenAt and revokes from other devices have no push.
  const devices = useQuery({
    ...trpc.devices.list.queryOptions(),
    staleTime: 0,
    refetchInterval: remaining > 0 ? 2000 : false,
    meta: { inlineError: true },
  });
  const revoke = useMutation(
    trpc.devices.revoke.mutationOptions({
      meta: { inlineError: true },
      onSuccess: () => queryClient.invalidateQueries({ queryKey: trpc.devices.list.queryKey() }),
    }),
  );
  const setPcAccess = useMutation(
    trpc.devices.setPcAccess.mutationOptions({
      meta: { inlineError: true },
      onSuccess: () =>
        Promise.all([
          queryClient.invalidateQueries({ queryKey: trpc.devices.list.queryKey() }),
          queryClient.invalidateQueries({ queryKey: trpc.pairing.session.queryKey() }),
        ]),
    }),
  );
  return { createCode, now, remaining, devices, revoke, setPcAccess };
}
type Pairing = ReturnType<typeof usePairing>;

/** What the owner reads beside a paired device's name. */
export function scopeLabel(scope: string) {
  if (scope === 'owner-desk') return m.device_scope_owner_desk();
  return scope === 'guest' ? m.device_scope_guest() : m.device_scope_deck();
}

function Step({ n, active = false, children }: { n: number; active?: boolean; children: ReactNode }) {
  return (
    <li className={`flex items-start gap-md ${n > 1 ? 'border-t border-dashed border-border pt-lg' : ''}`}>
      <span
        aria-hidden
        className={`flex size-xl shrink-0 items-center justify-center rounded-full text-label tabular-nums ${active ? 'bg-primary text-primary-foreground' : 'bg-surface'}`}
      >
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-sm">{children}</div>
    </li>
  );
}

/** Two steps to connect a phone: open the deck (the QR, only with a LAN address), then type the code in the app. */
function ConnectPanel({ pairing: { createCode, remaining } }: { pairing: Pairing }) {
  const trpc = useTRPC();
  const deckUrl = useQuery(trpc.devices.deckUrl.queryOptions());
  const session = useQuery(trpc.pairing.session.queryOptions());
  return (
    <Panel title={m.devices_connect_title()}>
      <ol className="flex flex-col gap-lg">
        <Step n={1}>
          {deckUrl.isPending ? (
            <output
              aria-label={m.tile_loading()}
              className="flex w-full flex-col text-body motion-safe:animate-loading-in"
            >
              <span aria-hidden="true" className="flex h-lh items-center">
                <Bone className="h-md w-full rounded-sm" />
              </span>
              <span aria-hidden="true" className="flex h-lh items-center">
                <Bone className="h-md w-2/3 rounded-sm" />
              </span>
            </output>
          ) : deckUrl.isSuccess && !deckUrl.data ? (
            <span className="text-body text-muted-foreground">{m.devices_step_open_lan()}</span>
          ) : (
            <>
              <span className="text-body">{m.devices_step_open()}</span>
              <QrSection />
            </>
          )}
        </Step>
        <Step n={2} active>
          <span className="text-body">{m.devices_step_code()}</span>
          <div className="flex flex-wrap items-center gap-sm">
            <RegistryButton
              secondary
              label={m.devices_create_code()}
              action={() => createCode.mutateAsync({ scope: 'deck' })}
              disabled={createCode.isPending}
            />
            {(session.data?.kind === 'loopback' ||
              (session.data?.kind === 'device' && session.data.scope === 'owner-desk')) && (
              <RegistryButton
                secondary
                label={m.devices_connect_computer()}
                action={() => createCode.mutateAsync({ scope: 'owner-desk' })}
                disabled={createCode.isPending}
              />
            )}
          </div>
          {createCode.data && remaining > 0 && (
            <div className="flex w-full flex-col gap-xs">
              {/* Two groups of three to read aloud and type; the gap is visual only, so the text stays six digits. */}
              <output aria-label={m.devices_code_label()} className="text-display tabular-nums">
                {/* Inline spans: flex items are blocks, and innerText would split the code with a newline. */}
                <span>{createCode.data.code.slice(0, 3)}</span>
                <span className="ml-md">{createCode.data.code.slice(3)}</span>
              </output>
              <p className="text-caption text-muted-foreground tabular-nums">
                {m.devices_code_expires({ seconds: remaining })}
              </p>
            </div>
          )}
          {createCode.data && remaining === 0 && (
            <p className="text-caption text-muted-foreground">{m.devices_code_expired()}</p>
          )}
        </Step>
      </ol>
    </Panel>
  );
}

export function PhonesList({
  pairing: { devices, revoke, setPcAccess, now },
  maxRows,
}: {
  pairing: Pairing;
  maxRows?: number;
}) {
  return (
    <section
      className={`flex flex-col ${maxRows === undefined ? 'gap-md' : 'gap-sm'}`}
      aria-label={m.devices_phones_title()}
    >
      <h3 className="text-label text-muted-foreground">{m.devices_phones_title()}</h3>
      {devices.isPending && (
        <output
          aria-label={m.tile_loading()}
          className={`flex items-center gap-md border-t border-dashed border-border motion-safe:animate-loading-in ${maxRows === undefined ? 'py-md' : 'py-sm'}`}
        >
          <Bone className="size-icon-lg shrink-0 rounded-sm" />
          <span aria-hidden="true" className="flex min-w-0 flex-1 flex-col">
            <span className="flex h-lh items-center text-label">
              <Bone className="h-md w-3xl rounded-sm" />
            </span>
            <span className="flex h-lh items-center text-caption">
              <Bone className="h-sm w-2xl rounded-sm" />
            </span>
            {maxRows === undefined && (
              <>
                <span className="flex h-lh items-center text-caption">
                  <Bone className="h-sm w-3xl rounded-sm" />
                </span>
                <span className="flex h-lh items-center text-caption">
                  <Bone className="h-sm w-3xl rounded-sm" />
                </span>
              </>
            )}
          </span>
          <Bone className="h-touch w-3xl shrink-0 rounded-full" />
        </output>
      )}
      {devices.isError && (
        <p role="alert" className="text-caption text-danger">
          {formatPeerError(devices.error, m.pc_off(), m.devices_list_error())}
        </p>
      )}
      {devices.data?.length === 0 && (
        <EmptyState
          variant={maxRows === undefined ? undefined : 'compact'}
          illustration={<DeviceMobileIcon className="size-3xl text-muted-foreground" aria-hidden />}
          title={m.devices_empty()}
          description={m.devices_empty_hint()}
        />
      )}
      {devices.data && devices.data.length > 0 && (
        <ul className="flex flex-col">
          {devices.data.slice(0, maxRows).map((device) => (
            <li
              key={device.id}
              className={`flex items-center gap-md border-t border-dashed border-border ${maxRows === undefined ? 'py-md' : 'py-sm'}`}
            >
              {device.scope === 'owner-desk' ? (
                <DesktopIcon className="size-icon-lg shrink-0 text-muted-foreground" aria-hidden />
              ) : (
                <DeviceMobileIcon className="size-icon-lg shrink-0 text-muted-foreground" aria-hidden />
              )}
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex items-baseline gap-sm">
                  <span className="truncate text-label" title={device.name}>
                    {device.name}
                  </span>
                  <span className="shrink-0 text-caption text-muted-foreground">{scopeLabel(device.scope)}</span>
                </div>
                <span className="text-caption text-muted-foreground">
                  {m.device_last_seen({ when: lastSeen(device.lastSeenAt, now) })}
                </span>
                {maxRows === undefined && device.scope === 'owner-desk' && (
                  <Switch
                    size="sm"
                    checked={device.pcAccess}
                    onCheckedChange={(pcAccess) => setPcAccess.mutateAsync({ id: device.id, pcAccess })}
                    label={m.device_pc_access()}
                    description={m.device_pc_access_note()}
                    className="mt-2xs"
                  />
                )}
                {maxRows === undefined && device.lastSeenIp && (
                  <span className="text-caption break-all text-muted-foreground">
                    {m.device_last_ip({ ip: device.lastSeenIp })}
                  </span>
                )}
                {maxRows === undefined && device.expiresAt && (
                  <span className="text-caption text-muted-foreground">
                    {device.expiresAt <= now
                      ? m.device_token_expired()
                      : m.device_token_expires({ date: new Date(device.expiresAt).toLocaleDateString('it-IT') })}
                  </span>
                )}
              </div>
              <HoldButton
                label={m.device_revoke_hold({ name: device.name })}
                idle={m.device_revoke()}
                done={m.device_revoked()}
                outline
                onConfirm={() => revoke.mutateAsync({ id: device.id, confirmed: true })}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * The Dispositivi page as grid cells: connecting a phone and this PC's own devices on the left (5 columns), who has
 * access on the right (7). `fill` makes both columns as tall as the surface, the right panel scrolling inside.
 */
export function DevicesBoard({ fill = false }: { fill?: boolean }) {
  const trpc = useTRPC();
  const pairing = usePairing();
  const agents = useQuery({ ...trpc.agents.list.queryOptions(), enabled: pairing.devices.isSuccess });
  return (
    <>
      <div className="col-span-5 flex min-h-0 min-w-0 flex-col gap-lg">
        <ConnectPanel pairing={pairing} />
        <ServicesPanel className={fill ? 'min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto clip-card' : ''} />
      </div>
      <Panel
        title={m.devices_access_title()}
        className={`col-span-7 ${fill ? 'min-h-0 [scrollbar-gutter:stable] overflow-y-auto clip-card' : ''}`}
        action={
          pairing.devices.data &&
          agents.data && (
            <span className="text-caption text-muted-foreground">
              {m.devices_access_count({ devices: pairing.devices.data.length, agents: agents.data.length })}
            </span>
          )
        }
      >
        <PhonesList pairing={pairing} />
        <AgentsSection enabled={pairing.devices.isSuccess} />
      </Panel>
    </>
  );
}
