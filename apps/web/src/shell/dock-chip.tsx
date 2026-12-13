import { useState, type ReactNode, type Ref } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { INTERACTION_PRESS } from '../components/ui/ui-interaction-motion.ts';

/** One spring for everything that moves in the dock, so chips, highlight and handle settle together. */
export const DOCK_SPRING = { type: 'spring', bounce: 0.15, duration: 0.45 } as const;

/**
 * Seconds the highlight takes to jump `chips` chip widths. A spring has the same settling time at any distance, so a long
 * jump moved much faster than a short one: the time grows with the square root of the distance (one chip keeps 0.45 s).
 */
export function highlightDuration(chips: number) {
  return DOCK_SPRING.duration - 0.25 + 0.25 * Math.sqrt(Math.max(1, chips));
}

/** The dock's transition, instant under reduced motion (Motion's own reduced mode still fades opacity). */
export function useDockTransition() {
  return useReducedMotion() ? { duration: 0 } : DOCK_SPRING;
}

const base =
  'relative flex h-touch shrink-0 cursor-pointer items-center justify-center rounded-full px-md text-label focus-visible:outline-2 focus-visible:outline-ring';

/**
 * A dock chip: icon, a text that folds away while the dock is open, and the shared highlight that slides to the
 * selected chip (`layoutId`). Inside an `AnimatePresence` it scales in and out while its width opens or closes, so
 * its neighbours slide.
 */
export function DockChip({
  label,
  selected = false,
  expanded,
  folded,
  icon,
  text,
  children,
  overlay,
  onClick,
  ref,
  keyshortcuts,
  jump = 1,
}: {
  label: string;
  selected?: boolean;
  expanded: boolean;
  folded: boolean;
  icon: ReactNode;
  text?: ReactNode;
  children?: ReactNode;
  /** Drawn over the whole chip (the phase ping). */
  overlay?: ReactNode;
  onClick: (button: HTMLButtonElement) => void;
  ref?: Ref<HTMLButtonElement>;
  keyshortcuts?: string;
  /** How many chip widths the highlight travels to reach this chip. */
  jump?: number;
}) {
  const transition = useDockTransition();
  const highlight = transition === DOCK_SPRING ? { ...DOCK_SPRING, duration: highlightDuration(jump) } : transition;
  return (
    // The wrapper animates its width from and to 0, so the dock around it grows and shrinks frame by frame.
    <motion.div
      initial={{ width: 0, opacity: 0, scale: 0.8, overflow: 'hidden' }}
      animate={{ width: 'auto', opacity: 1, scale: 1, transitionEnd: { overflow: 'visible' } }}
      exit={{ width: 0, opacity: 0, scale: 0.8, overflow: 'hidden' }}
      transition={transition}
      className="flex shrink-0"
    >
      <button
        ref={ref}
        type="button"
        className={`${base} ${INTERACTION_PRESS} ${selected ? 'text-primary-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}
        aria-label={label}
        aria-expanded={expanded}
        aria-keyshortcuts={keyshortcuts}
        onClick={(event) => onClick(event.currentTarget)}
      >
        {selected && (
          <motion.span
            aria-hidden
            layoutId="dock-chip-highlight"
            transition={highlight}
            className="absolute inset-0 rounded-full bg-primary"
          />
        )}
        {overlay}
        <span className="relative flex items-center">
          {icon}
          {text !== undefined && (
            <span aria-hidden className="dock-chip-label" data-folded={folded ? '' : undefined}>
              {text}
            </span>
          )}
          {children}
        </span>
      </button>
    </motion.div>
  );
}

/** Rings twice around its parent when `phase` changes after mount (a Pomodoro phase ended); nothing on load. */
export function PhasePing({ phase }: { phase: string | undefined }) {
  const [first] = useState(phase);
  if (phase === first) return null;
  return (
    <span
      key={phase}
      aria-hidden
      className="dock-ping pointer-events-none absolute inset-0 rounded-full border border-accent"
    />
  );
}
