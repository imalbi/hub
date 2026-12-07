# Widgets (Panoramica)

From `apps/web/AGENTS.md`; read it before touching widgets or the Panoramica board.

- **One rule per size (step 67):** Piccolo (`3x1`) shows title and state on top, one large value with its caption bottom left, at most one control bottom right, and clicking outside a control opens the page; Medio (`6x1`) puts Piccolo on the left and the next action with its command on the right; Grande (`6x2`) shows a short list of at most six rows with one action per row plus a footer count of omitted items and the page link.
- A widget is `modules/<name>/widget.tsx` exporting a component that takes `size` and renders a variant per size, listed in `shell/widgets.ts` (or a module's `widgets` in `lib/modules.ts`) with its allowed sizes (the default layout is in `shell/widgets.ts`). A widget fills its cell (`h-full`) and the cell clips (no scrollbars on a widget); only the device list, the one content that grows, scrolls inside its own widget; small variants put the label on top and the one figure large at the bottom.
- Content inside a widget sizes from the cell, never from page-level tokens: see the Media module rules for its cover sizing regression.
- `components/split-pill.tsx` (`SplitPill`) is the one pattern for a button that splits into two actions and merges back (from the owner's marked reference "Confirm and cancel buttons that morph"); use it for any such pair instead of a new animation. The board's Modifica/Ripristina/Fine uses it. CSS `.split-pill` in index.css; the extra button stays mounted and `inert` so it can animate out.
