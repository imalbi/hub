import { PowerIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { Panel } from '../components/panel.tsx';
import { ActionButton } from '../components/ui/action-button.tsx';
import { LoadingSkeleton } from '../components/ui/loading-skeleton.tsx';
import { PillSelect } from '../components/ui/pill-select.tsx';
import { useNodeState } from '../lib/node-state.ts';
import { useTRPC } from '../lib/trpc.ts';
import { useWake } from '../modules/wake/use-wake.ts';
import { m } from '../paraglide/messages.js';
import { PushSwitch, usePushNotifications } from '../shell/push-switch.tsx';
import { useTheme } from '../theme/theme.tsx';
import { useThemeOptions } from '../theme/use-theme-options.ts';
import { moduleLabel } from './module-label.ts';

function ThisPhone() {
  const { theme, setTheme } = useTheme();
  const options = useThemeOptions();
  const push = usePushNotifications();
  return (
    <Panel title={m.settings_phone_this()} className="gap-md! p-md!">
      <div className="flex min-h-touch items-center justify-between gap-sm">
        <span className="text-body">{m.theme_title()}</span>
        <PillSelect
          size="md"
          align="end"
          label={m.theme_title()}
          options={options.map(({ id, label }) => ({ value: id, label }))}
          value={theme}
          onValueChange={setTheme}
        />
      </div>
      <div className="flex flex-col gap-2xs border-t border-dashed border-border pt-md">
        <PushSwitch push={push} />
      </div>
    </Panel>
  );
}

/** Nothing to wake without a target: then there is no panel. */
function Pc() {
  const { target, sendAsync } = useWake();
  const online = useNodeState()?.peers.some((peer) => peer.online) ?? false;
  if (!target) return null;
  return (
    <Panel title={m.settings_phone_pc()} className="gap-md! p-md!">
      <div className="flex min-h-touch items-center justify-between gap-sm">
        <div className="min-w-0">
          <p className="text-body">{online ? m.settings_phone_pc() : m.wake_title()}</p>
          <p className="text-label text-muted-foreground">
            {online ? m.settings_phone_pc_on() : m.settings_phone_pc_off()}
          </p>
        </div>
        {!online && (
          <ActionButton
            variant="outline"
            size="md"
            icon={<PowerIcon className="size-icon-sm" aria-hidden />}
            label={m.wake_state()}
            labels={{ pending: m.wake_pending(), success: m.wake_success(), error: m.wake_retry() }}
            action={sendAsync}
          />
        )}
      </div>
    </Panel>
  );
}

/** Modules someone switched off or that did not start. One that runs on the other machine is where it belongs. */
function ModulesToCheck() {
  const trpc = useTRPC();
  const modules = useQuery(trpc.settings.modules.queryOptions(undefined, { meta: { inlineError: true } }));
  const rows = modules.data
    ?.filter(({ status, reason }) => status === 'failed' || (status === 'off' && !reason?.endsWith('-node')))
    .map(({ name, status }) => ({ name, label: moduleLabel(name), failed: status === 'failed' }))
    .toSorted((a, b) => Number(b.failed) - Number(a.failed) || a.label.localeCompare(b.label, 'it'));
  if (rows?.length === 0) return null;
  return (
    <Panel title={m.settings_phone_modules()} className="gap-sm! p-md!">
      {rows ? (
        <ul className="flex flex-col divide-y divide-dashed divide-border">
          {rows.map(({ name, label, failed }) => (
            <li key={name} className="flex min-h-touch items-center justify-between gap-sm">
              <span className="min-w-0 truncate text-body">{label}</span>
              <span className={`shrink-0 text-label ${failed ? 'text-danger' : 'text-muted-foreground'}`}>
                {failed ? m.settings_state_failed() : m.settings_state_off()}
              </span>
            </li>
          ))}
        </ul>
      ) : modules.isError ? (
        <div role="alert" className="flex flex-col items-start gap-sm">
          <p className="text-body text-danger">{m.settings_unavailable()}</p>
          <ActionButton variant="outline" size="md" label={m.content_retry()} action={() => modules.refetch()} />
        </div>
      ) : (
        <LoadingSkeleton label={m.settings_loading()} rows={3} />
      )}
    </Panel>
  );
}

/** Impostazioni on a phone: this device, waking the PC and what needs a look. The rest is changed from the PC. */
export function PhoneSettings() {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-md overflow-y-auto overscroll-contain pt-xs pb-phone-clear">
      <h1 className="px-2xs text-heading font-semibold text-foreground">{m.zone_settings()}</h1>
      <ThisPhone />
      <Pc />
      <ModulesToCheck />
      <p className="px-2xs text-label text-muted-foreground">{m.settings_phone_from_pc()}</p>
    </div>
  );
}
