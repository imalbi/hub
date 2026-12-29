# UI provenance

Hairline components retain their MIT copyright and license URL in each source header: https://hairlineui.com/license#components. Hub adaptations are described in [AGENTS.md](AGENTS.md). Keep these notices when editing or redistributing; the build collects third-party notices separately.

## Hairline sources

`action-button.tsx`, `badge.tsx`, `button-group.tsx`, `calendar.tsx`, `checkbox.tsx`, `command-palette.tsx`, `dialog.tsx`, `empty-state-scenes.ts`, `empty-state.tsx`, `field.tsx`, `floating.ts`, `hold-to-confirm.tsx`, `icon-morph.tsx`, `input.tsx`, `json-inspector.tsx`, `json-tree.ts`, `kbd.tsx`, `liquid-tabs.tsx`, `log-stream.tsx`, `menu-panel.tsx`, `modal.ts`, `multi-select.tsx`, `number-roll.tsx`, `password-input.tsx`, `pill-select.tsx`, `popover.tsx`, `search-input.tsx`, `select.tsx`, `sheet.tsx`, `slider.tsx`, `split-button.tsx`, `status-bars.tsx`, `status-button.tsx`, `stepper-input.tsx`, `switch.tsx`, `tag-input.tsx`, `text-morph.tsx`, `textarea.tsx`, `toast-stack.tsx`, `tooltip.tsx`, `ui-interaction-motion.ts`, `use-hold-confirm.ts`, `use-token-flip.ts`.

The original imports were vendored by hand or copied from a CLI scratch directory, as recorded in AGENTS.md and Git history. No upstream revision was recorded at import time. Do not invent a revision or claim synchronization with today's upstream; record the exact source revision when a future refresh actually checks it.

`prompt-composer.tsx`, `clarifying-question.tsx`, `approval-card.tsx` and `chat-notice.tsx` were imported from `https://hairlineui.com/r/<name>.json` on 2026-12-10, mapped to Hub tokens and Phosphor icons, with `approval-card.tsx` wired to the house `HoldButton`. `thinking-trace.tsx` replaced `tool-call.tsx` from `https://hairlineui.com/r/thinking-trace.json` on 2026-12-14.

`swipe-actions.tsx` and `use-swipe-row.ts` were imported from `https://hairlineui.com/r/swipe-actions.json` on 2026-12-29, mapped to Hub tokens (trailing side only, 24 px left-edge guard, focus-only accessible action button, `ui-interaction-motion.ts` reused unchanged).

## Hub originals

`crossfade.tsx`, `fading-line.tsx` and `loading-skeleton.tsx` were added in Hub commit `71fa8b2` on 2026-11-18 as application components. They have no Hairline copyright header because they are not vendored Hairline files. Their headers point here to distinguish this provenance from the adjacent vendored components. `list-end.tsx` is a Hub original as well (2026-12-23). `button.tsx` and `button-styles.ts` are Hub originals too (2026-12-26); the looks in `button-styles.ts` were moved out of the Hairline `action-button.tsx`. Tests in this directory are Hub originals too.
