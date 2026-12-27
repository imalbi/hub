import { useSyncExternalStore } from 'react';
import { formatForDisplay, useHotkey, useHotkeyRegistrations } from '@tanstack/react-hotkeys';
import { Dialog } from '../components/ui/dialog.tsx';
import { Kbd } from '../components/ui/kbd.tsx';
import { shortcutGroups } from '../lib/shortcut-groups.ts';
import { m } from '../paraglide/messages.js';
import { onShortcutsChange, setShortcutsOpen, shortcutsOpen } from './shortcuts-store.ts';

/** The keys of each live shortcut that has a name, by group; "Ovunque" first, then the order the pages registered in. */
function useLiveShortcuts() {
  const groups = new Map<string, Map<string, string[][]>>([[shortcutGroups.everywhere(), new Map()]]);
  for (const { status, hotkey, options } of useHotkeyRegistrations()) {
    const { name, group = shortcutGroups.everywhere() } = options.meta ?? {};
    if (status !== 'active' || !name) continue;
    const rows = groups.get(group) ?? new Map<string, string[][]>();
    groups.set(group, rows);
    // One row for one action, however many keys reach it.
    // Held together ("Ctrl+K") or one after the other ("V", "P"), each key has its own cap, as in the dock.
    const keys = [hotkey]
      .flat()
      .flatMap((key) => formatForDisplay(key).split('+'))
      .map((key) => key.replace('␣', m.shortcuts_space()));
    const ways = rows.get(name) ?? [];
    if (!ways.some((way) => way.join(' ') === keys.join(' '))) rows.set(name, [...ways, keys]);
  }
  return [...groups].filter(([, rows]) => rows.size > 0);
}

function ShortcutList({ groups }: { groups: ReturnType<typeof useLiveShortcuts> }) {
  return (
    <div className={`grid gap-xl pb-md ${groups.length > 1 ? 'sm:grid-cols-2' : ''}`}>
      {groups.map(([group, rows]) => (
        <section key={group} className="flex flex-col gap-xs">
          <h3 className="text-caps text-muted-foreground">{group}</h3>
          <ul className="flex flex-col gap-2xs">
            {[...rows].map(([name, ways]) => (
              <li key={name} className="flex items-center justify-between gap-md">
                <span className="min-w-0 text-label text-foreground">{name}</span>
                <span className="flex shrink-0 items-center gap-sm">
                  {ways.map((keys) => (
                    <span key={keys.join(' ')} className="flex gap-2xs">
                      {keys.map((key, index) => (
                        <Kbd key={index}>{key}</Kbd>
                      ))}
                    </span>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** Every shortcut that works right now: "?" on any desk page, or the palette. */
export function ShortcutsSheet() {
  const open = useSyncExternalStore(onShortcutsChange, shortcutsOpen);
  const groups = useLiveShortcuts();
  useHotkey(
    '?',
    (event) => {
      event.preventDefault();
      setShortcutsOpen(true);
    },
    { meta: { name: m.shortcuts_open(), group: shortcutGroups.everywhere() } },
  );
  return (
    <Dialog
      open={open}
      onOpenChange={setShortcutsOpen}
      title={m.shortcuts_title()}
      closeLabel={m.shortcuts_close()}
      size={groups.length > 1 ? 'lg' : 'sm'}
    >
      <ShortcutList groups={groups} />
    </Dialog>
  );
}
