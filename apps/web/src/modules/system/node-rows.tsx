import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DeviceRow } from '../../components/device-row.tsx';
import { Badge } from '../../components/ui/badge.tsx';
import { useNodeState, type NodesState } from '../../lib/node-state.ts';
import { useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import { uptimeText } from './uptime.ts';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const HIGH_TEMP_C = 40;

const decimalFormat = new Intl.NumberFormat('it', { maximumFractionDigits: 1 });
const timeFormat = new Intl.DateTimeFormat('it', { hour: '2-digit', minute: '2-digit' });

function diskText(freeDiskBytes: number): string {
  if (freeDiskBytes >= GIB) return m.system_node_disk_gb({ value: decimalFormat.format(freeDiskBytes / GIB) });
  return m.system_node_disk_mb({ value: Math.round(freeDiskBytes / MIB) });
}

type PeerState = NodesState['peers'][number];

function peerStateText(peer: PeerState, nowMs: number): string {
  if (peer.online) {
    if (peer.lastSeenAt === null) return m.system_peer_online();
    const duration = uptimeText(Math.max(0, Math.floor((nowMs - peer.lastSeenAt) / 1000)));
    return m.system_peer_online_duration({ duration });
  }
  if (peer.lastSeenAt === null) return m.system_peer_offline();
  return m.system_peer_offline_last_seen({ time: timeFormat.format(new Date(peer.lastSeenAt)) });
}

export function NodeRows() {
  const trpc = useTRPC();
  // Uptime, free disk and battery change on the server with no push or poll.
  const health = useQuery(trpc.health.queryOptions(undefined, { staleTime: 0 }));
  const nodesState = useNodeState();
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const data = health.data;
  const peers = nodesState?.role === 'primary' ? nodesState.peers : [];
  const showSelf = Boolean(data && (data.role === 'primary' || data.battery));
  if (!showSelf && peers.length === 0) return null;

  const selfLabel = data?.role === 'primary' ? m.system_node_primary() : m.system_node_local();
  const battery = data?.battery ?? null;
  const selfParts = data
    ? [
        uptimeText(data.uptime),
        diskText(data.freeDiskBytes),
        battery
          ? m.system_node_battery({ level: battery.level, temp: decimalFormat.format(battery.temperatureC) })
          : null,
      ].filter((part) => part !== null)
    : [];

  return (
    <>
      {showSelf && data && (
        <DeviceRow label={selfLabel} state={selfParts.join(' · ')}>
          {battery && battery.temperatureC > HIGH_TEMP_C ? (
            <output aria-label={m.system_node_temp_warning()}>
              <Badge tone="warning" size="sm">
                {m.system_node_temp_warning()}
              </Badge>
            </output>
          ) : null}
        </DeviceRow>
      )}
      {peers.map((peer) => (
        <DeviceRow key={peer.nodeId} label={peer.name} state={peerStateText(peer, nowMs)}>
          {peer.online && peer.skew !== null && peer.skew !== 'ok' ? (
            <output aria-label={m.node_clock_skew()}>
              <Badge tone="warning" size="sm">
                {m.node_clock_skew()}
              </Badge>
            </output>
          ) : null}
        </DeviceRow>
      ))}
    </>
  );
}
