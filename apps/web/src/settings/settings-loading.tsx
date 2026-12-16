import { Panel } from '../components/panel.tsx';
import { ActionButton } from '../components/ui/action-button.tsx';
import { Bone } from '../components/ui/loading-skeleton.tsx';
import { m } from '../paraglide/messages.js';

export function SettingsLoading({ title, module = false }: { title: string; module?: boolean }) {
  const actions = (
    <div className="ml-auto flex items-center gap-sm">
      <ActionButton variant="outline" disabled>
        {m.settings_cancel()}
      </ActionButton>
      <ActionButton disabled>{m.settings_save()}</ActionButton>
    </div>
  );
  return (
    <div className="flex flex-col gap-lg">
      {module ? (
        <header className="sticky top-0 z-10 -mb-sm flex flex-col gap-xs bg-surface pt-lg pb-sm">
          <div className="flex flex-wrap items-center gap-lg">
            <h2 className="text-heading">{title}</h2>
            <Bone className="h-md w-3xl rounded-sm" />
            {actions}
          </div>
        </header>
      ) : (
        <>
          <div className="sticky top-0 z-10 -mb-xs flex flex-wrap items-center gap-lg bg-surface pt-lg pb-xs">
            <h2 className="text-heading">{title}</h2>
            {actions}
          </div>
        </>
      )}
      <div className="grid grid-cols-12 items-start gap-lg">
        <Panel title={m.settings_essential()} className="col-span-7">
          <output aria-label={m.settings_loading()} className="grid grid-cols-2 gap-lg">
            {[0, 1, 2, 3].map((item) => (
              <span key={item} aria-hidden className="flex flex-col gap-xs">
                <Bone className="h-md w-3xl rounded-sm" />
                <Bone className="h-touch rounded-md" />
              </span>
            ))}
          </output>
        </Panel>
      </div>
    </div>
  );
}
