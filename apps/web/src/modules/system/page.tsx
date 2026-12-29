import { useMutation, useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { Fragment } from 'react';
import { DeviceRow } from '../../components/device-row.tsx';
import { HoldButton } from '../../components/hold-button.tsx';
import { Panel } from '../../components/panel.tsx';
import { PcOffNote } from '../../components/pc-off-note.tsx';
import { Readout } from '../../components/readout.tsx';
import { RegistryButton } from '../../components/registry-button.tsx';
import { Bone } from '../../components/ui/loading-skeleton.tsx';
import { useIsOn, useLiveModuleUIs } from '../../lib/enabled-modules.ts';
import { useModuleOffline, useNodeState } from '../../lib/node-state.ts';
import { useConnectionLost, useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import { moduleLabel } from '../../settings/module-label.ts';
import { AudioRows } from '../audio/system-rows.tsx';
import { BackupRow } from './backup-row.tsx';
import { MonitorRows } from './monitor-rows.tsx';
import { NodeRows } from './node-rows.tsx';
import { powerText } from './power-text.ts';
import { uptimeText } from './uptime.ts';
import { WebcamRow } from './webcam.tsx';

// Rows are direct children of the list: each draws a dashed line above itself, and a row that renders nothing leaves no line.
const rows = 'flex flex-col [&>*]:border-t [&>*]:border-dashed [&>*]:border-border [&>*]:py-xs';
// Phone only, on each DeviceRow: the name takes the free space and wraps, so one control stays on its right; two or
// more controls get their own line and share it.
const phoneRows = [
  'max-md:[&>fieldset>div>:first-child]:grow max-md:[&>fieldset>div>:first-child]:basis-1/2',
  'max-md:[&>fieldset>div>:first-child]:break-words',
  'max-md:[&>fieldset>div>:last-child:has(>button~button)]:basis-full',
  'max-md:[&>fieldset>div>:last-child:has(>button~button)]:flex-wrap',
  'max-md:[&>fieldset>div>:last-child:has(>button~button)]:gap-xs',
  'max-md:[&>fieldset>div>:last-child:has(>button~button)]>button]:grow',
].join(' ');

function LockRow() {
  const trpc = useTRPC();
  const lock = useMutation(trpc.system.lock.mutationOptions({ meta: { inlineError: true } }));
  return (
    <DeviceRow label={m.system_lock_row()} state={m.system_lock_detail()}>
      <RegistryButton secondary label={m.system_lock()} action={() => lock.mutateAsync()} />
    </DeviceRow>
  );
}

function WorkspaceRow({ name }: { name: 'communication' | 'music' }) {
  const trpc = useTRPC();
  const toggle = useMutation(trpc.system.toggleWorkspace.mutationOptions({ meta: { inlineError: true } }));
  const chat = name === 'communication';
  const label = chat ? m.system_communication() : m.system_music_app();
  return (
    <DeviceRow label={label} state={chat ? m.system_chat_detail() : m.system_music_detail()}>
      <RegistryButton
        secondary
        label={m.system_toggle_action()}
        name={m.system_toggle_name({ action: m.system_toggle_action(), label })}
        action={() => toggle.mutateAsync({ name })}
      />
    </DeviceRow>
  );
}

function ModuleRows() {
  return useLiveModuleUIs().flatMap((module) =>
    [module.systemRows ?? []].flat().map((Row, index) => <Row key={`${module.name}-${index}`} />),
  );
}

function PcModuleRows() {
  return useLiveModuleUIs().flatMap((module) =>
    [module.pcRows ?? []].flat().map((Row, index) => <Row key={`${module.name}-${index}`} />),
  );
}

function LocalEngineRow() {
  const trpc = useTRPC();
  const localEngine = useSubscription(trpc.system.onLocalEngine.subscriptionOptions());
  if (!localEngine.data?.spilled) return null;
  return <DeviceRow label={m.system_local_engine()} state={m.system_local_engine_spilled()} />;
}

function MissingToolsRows() {
  const trpc = useTRPC();
  const modules = useQuery(trpc.settings.modules.queryOptions(undefined, { retry: false }));
  const missing = modules.data?.filter((entry) => entry.status === 'on' && (entry.missingTools?.length ?? 0) > 0) ?? [];
  if (missing.length === 0) return null;
  return missing.map((entry) => {
    const label = moduleLabel(entry.name);
    const tools = entry.missingTools ?? [];
    const state =
      tools.length === 1
        ? m.system_missing_tool({ tool: tools[0] ?? '', module: label })
        : m.system_missing_tools({ tools: tools.join(', '), module: label });
    return <DeviceRow key={entry.name} label={label} state={state} />;
  });
}

/** The three power actions, each only by holding; equal widths on one line. */
function PowerHolds() {
  const trpc = useTRPC();
  const suspend = useMutation(trpc.system.suspend.mutationOptions({ meta: { inlineError: true } }));
  const reboot = useMutation(trpc.system.reboot.mutationOptions({ meta: { inlineError: true } }));
  const powerOff = useMutation(trpc.system.powerOff.mutationOptions({ meta: { inlineError: true } }));
  return (
    <fieldset className="mt-auto flex flex-col gap-sm border-t border-dashed border-border pt-md">
      <legend className="sr-only">{m.system_power_group()}</legend>
      <span aria-hidden className="text-caption text-muted-foreground">
        {m.system_power_legend()}
      </span>
      <div className="flex gap-xs max-md:flex-col">
        <HoldButton
          label={m.system_suspend_hold()}
          idle={m.system_suspend()}
          done={m.system_power_done()}
          outline
          className="flex-1"
          onConfirm={() => suspend.mutateAsync({ confirmed: true })}
        />
        <HoldButton
          label={m.system_reboot_hold()}
          idle={m.system_reboot()}
          done={m.system_power_done()}
          outline
          className="flex-1"
          onConfirm={() => reboot.mutateAsync({ confirmed: true })}
        />
        <HoldButton
          label={m.system_power_off_hold()}
          idle={m.system_power_off()}
          done={m.system_power_done()}
          outline
          className="flex-1"
          onConfirm={() => powerOff.mutateAsync({ confirmed: true })}
        />
      </div>
    </fieldset>
  );
}

/** A reading is "number unit" pairs, as the messages write it ("212 W", "3 h 12 min"). */
function Amounts({ text }: { text: string }) {
  const words = text.split(' ');
  return words.map((word, index) =>
    index % 2 ? null : (
      <Fragment key={words[index + 1]}>
        {index > 0 && ' '}
        <Readout unit={words[index + 1]}>{word}</Readout>
      </Fragment>
    ),
  );
}

/** `value` changes and is set in the figure face; `note` is the words shown when there is none. */
function Figure(props: { label: string; caption?: string; value: string | null; note?: string; pending?: boolean }) {
  return (
    <section aria-label={props.label} className="flex min-w-0 flex-col gap-3xs">
      <p className="text-caption text-muted-foreground tabular-nums">{props.caption ?? props.label}</p>
      {props.pending ? (
        <output aria-label={m.tile_loading()} className="flex h-lh items-center text-display">
          <Bone className="h-xl w-3xl rounded-sm" />
        </output>
      ) : (
        <p className="text-display">{props.value === null ? props.note : <Amounts text={props.value} />}</p>
      )}
    </section>
  );
}

/** The two readings at the foot of Audio. Without a powerstat directory Consumo is not there and Server takes the row. */
function Readings({ powerOn, showServer = true }: { powerOn: boolean; showServer?: boolean }) {
  const trpc = useTRPC();
  const power = useSubscription(trpc.system.onPower.subscriptionOptions(undefined, { enabled: powerOn }));
  // Uptime, free disk and battery change on the server with no push or poll.
  const health = useQuery(
    trpc.health.queryOptions(undefined, { enabled: showServer, staleTime: 0, meta: { inlineError: true } }),
  );
  const stale = useConnectionLost();
  const showPower = powerOn && power.data !== null;
  if (!showPower && !showServer) return null;
  const { figure, today } = powerText(power.data);
  const uptime = health.data ? uptimeText(health.data.uptime) : null;
  return (
    <div
      className={`mt-auto grid gap-lg border-t border-dashed border-border pt-md ${!(showPower && showServer) ? 'grid-cols-1' : 'grid-cols-2'} ${stale ? 'opacity-60' : ''}`}
    >
      {showPower && (
        <Figure
          label={m.power_title()}
          caption={m.power_label_today({ today })}
          value={figure}
          note={m.power_not_measured()}
          pending={power.data === undefined && !power.error}
        />
      )}
      {showServer && (
        <Figure
          label={m.server_panel_title()}
          value={uptime}
          note={health.error ? m.server_unreachable() : m.server_connecting()}
          pending={health.isPending}
        />
      )}
    </div>
  );
}

/** The place of a row still loading, as tall as the row. Only one of them speaks: without `label` it is silent. */
function RowBone({ label, pills, note = false }: { label: string | undefined; pills: number; note?: boolean }) {
  return (
    <output aria-label={label} aria-hidden={label === undefined || undefined} className="flex min-w-0 flex-col gap-sm">
      <div aria-hidden="true" className="flex flex-wrap items-center justify-between gap-md">
        <div className={`flex min-w-0 flex-col ${pills > 1 ? 'max-md:grow max-md:basis-1/2' : ''}`}>
          <span className="flex h-lh items-center text-label">
            <Bone className="h-md w-3xl rounded-sm" />
          </span>
          <span className="flex h-lh items-center text-caption">
            <Bone className="h-sm w-2xl rounded-sm" />
          </span>
        </div>
        <div
          className={`flex items-center gap-md ${pills > 1 ? 'max-md:basis-full max-md:flex-wrap max-md:gap-xs' : ''}`}
        >
          {Array.from({ length: pills }, (_, index) => (
            <Bone key={index} className={`h-touch w-3xl rounded-full ${pills > 1 ? 'max-md:grow' : ''}`} />
          ))}
        </div>
      </div>
      {note && (
        <span aria-hidden="true" className="flex h-lh items-center text-caption">
          <Bone className="h-sm w-3xl rounded-sm" />
        </span>
      )}
    </output>
  );
}

function DynamicRows({
  includePc = false,
  includeServer = true,
  includePcRows = false,
}: {
  includePc?: boolean;
  includeServer?: boolean;
  includePcRows?: boolean;
}) {
  const trpc = useTRPC();
  const monitors = useSubscription(trpc.system.onMonitors.subscriptionOptions(undefined, { enabled: includePc }));
  const backup = useQuery(trpc.backup.state.queryOptions(undefined, { enabled: includeServer, staleTime: 0 }));
  const health = useQuery(trpc.health.queryOptions(undefined, { enabled: includeServer, staleTime: 0 }));
  const modules = useQuery(trpc.settings.modules.queryOptions(undefined, { enabled: includeServer, retry: false }));
  const pcPending = includePc && !monitors.error && monitors.data === undefined;
  const serverPending = includeServer && (backup.isPending || health.isPending || modules.isPending);
  const pending = pcPending || serverPending;
  const showPcRows = includePc || includePcRows;
  return (
    <>
      {includePc &&
        (pending ? <RowBone label={m.tile_loading()} pills={3} /> : <MonitorRows monitors={monitors.data ?? []} />)}
      {showPcRows && <PcModuleRows />}
      {includePc && !pending && <LocalEngineRow />}
      {includeServer &&
        (pending ? (
          <RowBone label={includePc ? undefined : m.tile_loading()} pills={1} note />
        ) : (
          <>
            <MissingToolsRows />
            <ModuleRows />
            <BackupRow />
            <NodeRows />
          </>
        ))}
    </>
  );
}

/** Sistema on a primary linked to a PC: Server + Audio (when online) on the left, PC rows or PcOffNote on the right. */
function LinkedSystemTab({ systemOn, audioOn }: { systemOn: boolean; audioOn: boolean }) {
  const pcOffline = useModuleOffline('system') || !systemOn;
  const audioOffline = useModuleOffline('audio') || !audioOn;
  return (
    <div className="grid flex-1 grid-cols-2 gap-lg max-md:grid-cols-1 max-md:content-start max-md:gap-md">
      <div className="flex min-w-0 flex-col gap-lg max-md:gap-md">
        <Panel title={m.server_panel_title()} className="gap-sm">
          <div className={`${rows} ${phoneRows}`}>
            <DynamicRows />
          </div>
        </Panel>
        {!audioOffline && (
          <Panel title={m.audio_panel_title()} className="gap-sm">
            <div className={`${rows} ${phoneRows}`}>
              <AudioRows />
            </div>
            <Readings powerOn={!pcOffline} showServer={false} />
          </Panel>
        )}
      </div>
      <Panel title={m.system_pc_panel()} className="gap-sm">
        {pcOffline ? (
          <>
            <div className={`${rows} ${phoneRows} empty:hidden`}>
              <PcModuleRows />
            </div>
            <div className="flex flex-1 items-center justify-center">
              <PcOffNote />
            </div>
          </>
        ) : (
          <>
            <div className={`${rows} ${phoneRows}`}>
              <LockRow />
              <WorkspaceRow name="communication" />
              <WorkspaceRow name="music" />
              <WebcamRow />
              <DynamicRows includePc includeServer={false} />
            </div>
            <PowerHolds />
          </>
        )}
      </Panel>
    </div>
  );
}

/** Sistema in two inner panels of dashed rows (board "Righe", step 34): this PC, and audio with the readings at its foot. */
export function SystemTab() {
  const isOn = useIsOn();
  const nodesState = useNodeState();
  const systemOn = isOn('system');
  const audioOn = isOn('audio');
  if (nodesState?.role === 'primary' && nodesState.peers.length > 0) {
    return <LinkedSystemTab systemOn={systemOn} audioOn={audioOn} />;
  }
  if (!systemOn && !audioOn) {
    return (
      <div className="grid flex-1 grid-cols-1 gap-lg">
        <Panel title={m.server_panel_title()} className="gap-sm">
          <div className={`${rows} ${phoneRows}`}>
            <DynamicRows includePcRows />
          </div>
          <Readings powerOn={false} />
        </Panel>
      </div>
    );
  }
  return (
    <div
      className={`grid flex-1 gap-lg max-md:grid-cols-1 max-md:content-start max-md:gap-md ${systemOn && audioOn ? 'grid-cols-2' : 'grid-cols-1'}`}
    >
      {systemOn && (
        <Panel title={m.system_this_pc()} className="gap-sm">
          <div className={`${rows} ${phoneRows}`}>
            <LockRow />
            <WorkspaceRow name="communication" />
            <WorkspaceRow name="music" />
            <WebcamRow />
            <DynamicRows includePc />
          </div>
          <PowerHolds />
        </Panel>
      )}
      {audioOn ? (
        <Panel title={m.audio_panel_title()} className="gap-sm">
          <div className={`${rows} ${phoneRows}`}>
            {!systemOn && <DynamicRows includePcRows />}
            <AudioRows />
          </div>
          <Readings powerOn={systemOn} />
        </Panel>
      ) : (
        <Panel title={m.server_panel_title()} className="gap-sm">
          <Readings powerOn={systemOn} />
        </Panel>
      )}
    </div>
  );
}
