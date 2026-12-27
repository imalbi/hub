import { TextMorph } from './ui/text-morph.tsx';
import { Button } from './ui/button.tsx';

/**
 * A pill that opens one or more actions and merges back when closed, as in the owner's marked reference ("Confirm and
 * cancel buttons that morph"): the extra actions grow out of the main pill's left edge, their labels sharpening from a
 * blur, and the main label morphs letter by letter. Extra buttons stay mounted (inert) so they can animate out.
 */
export function SplitPill({
  open,
  label,
  onClick,
  actions,
}: {
  open: boolean;
  label: string;
  onClick: () => void;
  actions: { label: string; onClick: () => void; disabled?: boolean }[];
}) {
  return (
    <div className="split-pill flex items-center" data-open={open || undefined}>
      {actions.map((action) => (
        <span key={action.label} className="split-pill-extra" inert={!open} aria-hidden={!open}>
          <Button variant="outline" onClick={action.onClick} disabled={action.disabled}>
            {action.label}
          </Button>
        </span>
      ))}
      <Button
        variant="outline"
        size="lg"
        className="data-open:bg-primary data-open:text-primary-foreground"
        aria-label={label}
        data-open={open || undefined}
        onClick={onClick}
      >
        <TextMorph aria-hidden>{label}</TextMorph>
      </Button>
    </div>
  );
}
