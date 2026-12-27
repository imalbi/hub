import type { ReactNode } from 'react';
import { INTERACTION_FOCUS, INTERACTION_PRESS } from './ui-interaction-motion.ts';
import { toggleValue } from './toggle-value.ts';

/** A label that is not a string (an animated count) has no reliable text, so it must come with `name`. */
export type TogglePillOption<T extends string | number> = { id: T } &
  /** `name` is the accessible name when the visible label is shortened (Lun for lunedì). */
  ({ label: string; name?: string } | { label: Exclude<ReactNode, string>; name: string });

export interface TogglePillsProps<T extends string | number> {
  options: readonly TogglePillOption<T>[];
  /** Pressed ids; the component reports them in option order. */
  value: readonly T[];
  onValueChange: (next: T[]) => void;
  /** Accessible name of the group. */
  label: string;
  /** Pills share the row evenly, for short labels such as weekdays. */
  fill?: boolean;
  disabled?: boolean;
  className?: string;
}

/** Several independent choices as pills: each is an aria-pressed button, pressed is the foreground fill. One option is an on/off. */
export function TogglePills<T extends string | number>({
  options,
  value,
  onValueChange,
  label,
  fill = false,
  disabled = false,
  className = '',
}: TogglePillsProps<T>) {
  const order = options.map((option) => option.id);
  // A week stays on one row on the phone too; longer sets wrap at touch size.
  const fillClass = options.length > 7 ? 'basis-touch' : 'min-w-0 basis-0';
  return (
    <fieldset aria-label={label} disabled={disabled} className={`flex flex-wrap gap-xs ${className}`}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-label={option.name}
          aria-pressed={value.includes(option.id)}
          onClick={() => onValueChange(toggleValue(order, value, option.id))}
          className={`min-h-touch cursor-pointer rounded-full border border-border text-label text-foreground not-aria-pressed:hover:bg-muted disabled:cursor-default disabled:opacity-45 aria-pressed:border-foreground aria-pressed:bg-foreground aria-pressed:text-background ${
            fill ? `flex-1 px-0 ${fillClass}` : 'px-md'
          } ${INTERACTION_FOCUS} ${INTERACTION_PRESS}`}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}
