import { m } from '../paraglide/messages.js';

/** The headings of the shortcut sheet, for `meta.group`: one spelling for the shell and every module. */
export const shortcutGroups = {
  everywhere: () => m.shortcuts_everywhere(),
  page: () => m.shortcuts_page(),
  card: () => m.shortcuts_card(),
};
