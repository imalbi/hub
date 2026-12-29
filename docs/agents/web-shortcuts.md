# Keyboard shortcuts

Read before adding, changing or debugging a shortcut. They go through `@tanstack/react-hotkeys` (`useHotkey`, `useHotkeys`), never a `keydown` listener of its own: the "?" sheet (`shell/shortcuts-sheet.tsx`) lists what is registered.

- Defaults (`main.tsx`): `preventDefault` and `stopPropagation` off, `ignoreDefaultPrevented` on. A callback calls `preventDefault` only when it takes the key. Pass `ignoreDefaultPrevented: false` where the key counts even after another handler.
- A named shortcut shows in the sheet: `meta: { name, group }`, `name` in Italian (Paraglide or the module's `copy.ts`), `group` from `shortcutGroups` (`lib/shortcut-groups.ts`: `everywhere`, `page`, `card`). No `name`, not listed. Two registrations with one name share a row.
- Only shortcuts that can act now are listed: a key with nothing to do is registered with `enabled: false`.
- Text fields: the library already keeps character keys, arrows and Enter out of fields and of controls that own them. Escape and Ctrl/Meta chords fire in fields too. Set `ignoreInputs` to override; `isTypingTarget` (`lib/typing-target.ts`) is for a callback that runs in fields and must tell.
- Dialogs: a page shortcut checks `isDialogOpen()` (`lib/typing-target.ts`) so nothing moves behind a dialog. `@tanstack/hotkeys` skips `Escape` when `target` is `document` and focus is inside a native `<dialog>` (`yieldsEscape`); pass `target: dialog` to intercept `Escape` for an overlay inside that dialog. Outside a dialog omit the `target` key (`...(dialog ? { target: dialog } : {})`): passing `target: undefined` resolves to `null` in `adapter.js` and skips registration.
- Held keys: check `event.repeat` where one press means one action.
- A letter matches without Shift only (Caps Lock still works).
- Zones: digits 1-9, or "V" then the first letter of the zone's name no earlier zone took (`zoneLetters` in `shell/zone-sections.ts`). "V" because Relazioni uses "G".
- A module imports the library by its bare name (aliases in `apps/web/vite.config.ts` and `scripts/tsconfig.modules.json`).
- Playwright types "?" as a US keyboard does: `shortcuts.spec.ts` dispatches the Italian `keydown` by hand.
