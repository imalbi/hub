import { useRef, useState, type ReactNode } from 'react';
import type { Icon } from '@phosphor-icons/react';
import { MODAL_ROOT, useModal } from './ui/modal.ts';
import { m } from '../paraglide/messages.js';

interface LevelProps {
  label: string;
  icon: Icon;
  /** Null when the level cannot be read. */
  value: number | null;
  min?: number;
  disabled?: boolean;
  /** Switches that belong to this level, drawn under the pill. */
  actions?: ReactNode;
  /** Called once per gesture; the drawn level holds until it settles. */
  onCommit: (value: number) => Promise<unknown>;
}

const percent = (value: number | null) => (value === null ? m.tile_unavailable() : `${value}%`);

function LevelBody({ label, icon: LevelIcon, value, min = 0, disabled, actions, onCommit }: LevelProps) {
  const [draft, setDraft] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const drag = useRef<{ y: number; from: number } | null>(null);
  const off = disabled || value === null;
  // A lost reading drops an unsent gesture, so recovery shows the fresh value.
  if (off && draft !== null) setDraft(null);
  const shown = off ? value : (draft ?? value);

  function commit(next: number | null) {
    if (next === null || next === value || off) return;
    setFailed(false);
    onCommit(next).then(
      () => setDraft((current) => (current === next ? null : current)),
      () => {
        setDraft(null);
        setFailed(true);
      },
    );
  }

  return (
    <>
      <div className="pointer-events-none flex flex-col items-center gap-xs">
        <LevelIcon className="size-3xl" aria-hidden="true" />
        <span className="text-label">{label}</span>
        <span className="text-caption text-muted-foreground tabular-nums">{percent(shown)}</span>
      </div>
      <div
        data-level
        // The level moves with the finger from where it is: a tap never jumps it.
        onPointerDown={(event) => {
          if (off || shown === null) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { y: event.clientY, from: shown };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start) return;
          const height = event.currentTarget.getBoundingClientRect().height;
          const next = Math.round(start.from + ((start.y - event.clientY) / height) * (100 - min));
          setDraft(Math.min(100, Math.max(min, next)));
        }}
        onPointerUp={() => {
          if (!drag.current) return;
          drag.current = null;
          commit(draft);
        }}
        onPointerCancel={() => {
          drag.current = null;
          setDraft(null);
        }}
        className={`relative h-level-height w-level-width touch-none overflow-hidden rounded-level bg-muted has-focus-visible:outline has-focus-visible:outline-2 has-focus-visible:outline-ring ${off ? 'opacity-50' : 'cursor-grab'}`}
      >
        <div className="absolute inset-x-0 bottom-0 bg-foreground" style={{ height: `${shown ?? 0}%` }} />
        {/* raw-field: the hidden range behind the pill, as the house slider has */}
        <input
          type="range"
          aria-label={label}
          aria-valuetext={percent(shown)}
          aria-orientation="vertical"
          min={min}
          max={100}
          value={shown ?? min}
          disabled={off}
          onChange={(event) => setDraft(Number(event.target.value))}
          onKeyUp={() => commit(draft)}
          onBlur={() => commit(draft)}
          // Keyboard and screen readers only: the pill handles the pointer.
          className="pointer-events-none absolute inset-0 opacity-0"
        />
      </div>
      <p role="alert" className="min-h-xl text-caption text-danger">
        {failed ? m.tile_error() : null}
      </p>
      {actions}
    </>
  );
}

/** A level set on the whole screen with a tall pill, as iOS does for volume. A tap outside the pill closes it. */
export function LevelSlider({ open, onClose, ...level }: LevelProps & { open: boolean; onClose: () => void }) {
  const { dialog, mounted, shown } = useModal(open, onClose);
  if (!mounted) return null;
  return (
    <dialog
      ref={dialog}
      aria-label={level.label}
      // A sheet under it must not read this finger as its own drag.
      onPointerDown={(event) => event.stopPropagation()}
      className={MODAL_ROOT}
    >
      <div
        data-modal-panel
        tabIndex={-1}
        className={`flex size-full flex-col items-center justify-center gap-xl bg-background/70 backdrop-blur-glass transition-opacity duration-200 outline-none motion-reduce:transition-none ${shown ? 'opacity-100' : 'opacity-0'}`}
      >
        {/* The whole backdrop is the close button, under everything else. */}
        <button type="button" aria-label={m.deck_close()} onClick={onClose} className="absolute inset-0 -z-10" />
        <LevelBody {...level} />
      </div>
    </dialog>
  );
}

/** The phone's row for a level: name and value, a tap opens the slider. */
export function LevelRow(level: LevelProps) {
  const [open, setOpen] = useState(false);
  const { label, icon: LevelIcon, value, disabled } = level;
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={`${label}: ${percent(value)}`}
        disabled={disabled || value === null}
        onClick={() => setOpen(true)}
        className="group flex min-h-touch w-full min-w-0 items-center gap-sm text-label disabled:cursor-default"
      >
        <LevelIcon className="size-icon shrink-0 group-disabled:opacity-50" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-left group-disabled:text-muted-foreground">{label}</span>
        <span className="text-muted-foreground tabular-nums">{percent(value)}</span>
      </button>
      <LevelSlider {...level} open={open} onClose={() => setOpen(false)} />
    </>
  );
}
