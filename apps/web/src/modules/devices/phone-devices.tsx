import { DesktopIcon, DeviceMobileIcon, TerminalWindowIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useContext } from 'react';
import { HoldButton } from '../../components/hold-button.tsx';
import { Panel } from '../../components/panel.tsx';
import { ActionButton } from '../../components/ui/action-button.tsx';
import { Badge } from '../../components/ui/badge.tsx';
import { EmptyState } from '../../components/ui/empty-state.tsx';
import { LoadingSkeleton } from '../../components/ui/loading-skeleton.tsx';
import { lastSeen } from '../../lib/last-seen.ts';
import { formatPeerError } from '../../lib/peer-error.ts';
import { useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import { TabBarHide } from '../../shell/header-slot.tsx';
import { useTokenAgent } from './agents-section.tsx';
import { scopeLabel, usePairing } from './desk-panel.tsx';
import { PhoneTitle } from '../../components/phone-title.tsx';

function PhoneAgentRow({ id, name, now }: { id: number; name: string; now: number }) {
  const { calls, revoke } = useTokenAgent(id);
  const last = calls.data?.[0];
  return (
    <li className="flex items-center gap-md py-md">
      <TerminalWindowIcon className="size-icon-lg shrink-0 text-foreground" aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-body font-medium break-words text-foreground">{name}</span>
        <span className="text-label text-muted-foreground">{m.agents_token_kind()}</span>
        {calls.data && (
          <span className="text-caption text-muted-foreground">
            {last ? m.agents_last_call({ when: lastSeen(Date.parse(last.createdAt), now) }) : m.agents_no_calls()}
          </span>
        )}
      </div>
      <HoldButton
        label={m.agents_revoke_hold({ name })}
        idle={m.agents_revoke()}
        done={m.agents_revoked()}
        outline
        onConfirm={() => revoke.mutateAsync({ id, confirmed: true })}
      />
    </li>
  );
}

/** Dispositivi on a phone: list and revoke paired devices and remote agent tokens. Pairing and PC access stay on the PC. */
export function PhoneDevices() {
  const trpc = useTRPC();
  // With other tabs beside it (File), the title sits above the bar.
  const tabbed = useContext(TabBarHide) !== null;
  const { devices, revoke, now } = usePairing();
  const agents = useQuery({ ...trpc.agents.list.queryOptions(), enabled: devices.isSuccess });

  return (
    <div
      className={`-mx-md flex min-h-0 flex-1 flex-col gap-md overflow-y-auto overscroll-contain px-md pb-phone-clear ${tabbed ? '' : 'pt-xs'}`}
    >
      {!tabbed && <PhoneTitle className="px-2xs">{m.devices_title()}</PhoneTitle>}
      {devices.isPending && (
        <Panel className="gap-sm! p-md!">
          <LoadingSkeleton label={m.tile_loading()} rows={4} variant="list" leading="icon" trailing="pill" />
        </Panel>
      )}
      {devices.isError && (
        <div role="alert" className="flex flex-col items-start gap-sm rounded-lg bg-muted p-md">
          <p className="text-body text-danger">{formatPeerError(devices.error, m.pc_off(), m.devices_list_error())}</p>
          <ActionButton variant="outline" size="md" label={m.content_retry()} action={() => devices.refetch()} />
        </div>
      )}
      {devices.data && (
        <>
          <Panel title={m.devices_access_title()} className="gap-sm! p-md!">
            {devices.data.length === 0 ? (
              <EmptyState
                variant="compact"
                illustration={<DeviceMobileIcon className="size-3xl text-muted-foreground" aria-hidden />}
                title={m.devices_empty()}
                description={m.devices_empty_hint()}
              />
            ) : (
              <ul className="flex flex-col divide-y divide-dashed divide-border">
                {devices.data.map((device) => (
                  <li key={device.id} className="flex items-center gap-md py-md">
                    {device.scope === 'owner-desk' && !device.current ? (
                      <DesktopIcon className="size-icon-lg shrink-0 text-foreground" aria-hidden />
                    ) : (
                      <DeviceMobileIcon className="size-icon-lg shrink-0 text-foreground" aria-hidden />
                    )}
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="text-body font-medium break-words text-foreground">{device.name}</span>
                      <span className="text-label text-muted-foreground">{scopeLabel(device.scope)}</span>
                      <span className="text-caption text-muted-foreground">
                        {device.expiresAt && device.expiresAt <= now
                          ? m.device_token_expired()
                          : m.device_last_seen({ when: lastSeen(device.lastSeenAt, now) })}
                      </span>
                    </div>
                    {device.current ? (
                      <Badge size="sm" outline>
                        {m.devices_phone_this()}
                      </Badge>
                    ) : (
                      <HoldButton
                        label={m.device_revoke_hold({ name: device.name })}
                        idle={m.device_revoke()}
                        done={m.device_revoked()}
                        outline
                        onConfirm={() => revoke.mutateAsync({ id: device.id, confirmed: true })}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          {agents.data && agents.data.length > 0 && (
            <Panel title={m.agents_remote()} className="gap-sm! p-md!">
              <ul className="flex flex-col divide-y divide-dashed divide-border">
                {agents.data.map((agent) => (
                  <PhoneAgentRow key={agent.id} id={agent.id} name={agent.name} now={now} />
                ))}
              </ul>
            </Panel>
          )}
          <p className="px-2xs text-label text-muted-foreground">{m.devices_phone_from_pc()}</p>
        </>
      )}
    </div>
  );
}
