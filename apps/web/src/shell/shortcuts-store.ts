// The palette opens the sheet from outside its component: one flag, outside React.
let open = false;
const listeners = new Set<() => void>();

export function setShortcutsOpen(next: boolean) {
  open = next;
  for (const listener of listeners) listener();
}

export const shortcutsOpen = () => open;

export function onShortcutsChange(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
