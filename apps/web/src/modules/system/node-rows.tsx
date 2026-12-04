import { useQuery } from '@tanstack/react-query';
import { DeviceRow } from '../../components/device-row.tsx';
import { Badge } from '../../components/ui/badge.tsx';
import { useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import { uptimeText } from './uptime.ts';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const HIGH_TEMP_C = 40;

const decimalFormat = new Intl.NumberFormat('it', { maximumFractionDigits: 1 });

function diskText(freeDiskBytes: number): string {
  if (freeDiskBytes >= GIB) return m.system_node_disk_gb({ value: decimalFormat.format(freeDiskBytes / GIB) });
  return m.system_node_disk_mb({ value: Math.round(freeDiskBytes / MIB) });
}

export function NodeRows() {
  const trpc = useTRPC();
  const health = useQuery(trpc.health.queryOptions());
  const data = health.data;
  if (!data) return null;
  if (data.role !== 'primary' && !data.battery) return null;

  const label = data.role === 'primary' ? m.system_node_primary() : m.system_node_local();
  const battery = data.battery;
  const parts = [
    uptimeText(data.uptime),
    diskText(data.freeDiskBytes),
    battery ? m.system_node_battery({ level: battery.level, temp: decimalFormat.format(battery.temperatureC) }) : null,
  ].filter((part) => part !== null);

  return (
    <DeviceRow label={label} state={parts.join(' · ')}>
      {battery && battery.temperatureC > HIGH_TEMP_C ? (
        <output aria-label={m.system_node_temp_warning()}>
          <Badge tone="warning" size="sm">
            {m.system_node_temp_warning()}
          </Badge>
        </output>
      ) : null}
    </DeviceRow>
  );
}
