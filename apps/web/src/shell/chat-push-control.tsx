import { CaretDownIcon } from '@phosphor-icons/react';
import { MenuPanel, type MenuPanelTriggerProps } from '../components/ui/menu-panel.tsx';
import { useInteractionReducedMotion } from '../components/ui/ui-interaction-motion.ts';
import { m } from '../paraglide/messages.js';
import { PushSwitch, usePushNotifications } from './push-switch.tsx';

function createHubTrigger(reduced: boolean) {
  return function renderHubTrigger({ ref, open, toggle, ariaProps }: MenuPanelTriggerProps) {
    return (
      <h1 className="m-0 flex">
        <button
          ref={ref}
          type="button"
          onClick={toggle}
          {...ariaProps}
          className="inline-flex h-touch cursor-pointer items-center gap-2xs rounded-md pr-xs text-label text-foreground focus-visible:outline focus-visible:outline-accent"
        >
          <span>{m.chat_title()}</span>
          <CaretDownIcon
            aria-hidden="true"
            className="size-icon-sm"
            style={{
              transform: open ? 'rotate(180deg)' : 'none',
              transition: reduced ? 'none' : 'transform 300ms cubic-bezier(0.16,1,0.3,1)',
            }}
          />
        </button>
      </h1>
    );
  };
}

/** Hub header menu trigger and Web Push opt-in panel for /chat (off by default). */
export function ChatHubMenu() {
  const reduced = useInteractionReducedMotion();
  const push = usePushNotifications();

  return (
    <MenuPanel label={m.chat_menu_label()} align="start" minWidthRem={16.5} trigger={createHubTrigger(reduced)}>
      <div className="flex flex-col gap-2xs px-sm py-xs">
        <PushSwitch push={push} labelPosition="start" />
      </div>
    </MenuPanel>
  );
}
