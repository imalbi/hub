import { LoadingSkeleton } from '../../components/ui/loading-skeleton.tsx';
import { type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { useInWidget } from '../../shell/widget-context.ts';
import { Panel } from '../../components/panel.tsx';
import { m } from '../../paraglide/messages.js';
import {
  DIAL_MAX_MINUTES,
  DIAL_MIN_MINUTES,
  clampDialMinutes,
  dialKeyMinutes,
  dialProgress,
  pointerAngle,
  snapDialMinutes,
  startDialDrag,
  stepDialDrag,
} from './dial.ts';
import { usePomodoro } from './use-pomodoro.ts';
import { NumberRoll } from '../../components/ui/number-roll.tsx';
import { RegistryButton } from '../../components/registry-button.tsx';
import { PomodoroSettings } from './settings.tsx';

export function PomodoroPanel({
  compact = false,
  className = '',
  tag,
  footer,
  instrument = false,
}: {
  compact?: boolean;
  className?: string;
  tag?: string;
  footer?: ReactNode;
  instrument?: boolean;
}) {
  const timer = usePomodoro(tag);
  const widget = useInWidget();
  const disabled = timer.pending || timer.state === undefined || timer.connectionLost;
  if (instrument) return <InstrumentTimer timer={timer} disabled={disabled} tag={tag} footer={footer} />;
  return (
    <Panel
      title={m.pomodoro_title()}
      className={`${className} ${timer.connectionLost ? 'opacity-60' : ''}`}
      action={<PomodoroSettings settings={timer.state?.settings} />}
    >
      <progress aria-label={m.pomodoro_progress()} value={timer.progress} max={1} className="sr-only" />
      <div className="flex items-center gap-lg">
        {!compact && (
          <svg viewBox="0 0 100 100" aria-hidden className="pomodoro-ring size-4xl shrink-0">
            <circle cx="50" cy="50" r="46" className="stroke-border" />
            <circle
              cx="50"
              cy="50"
              r="46"
              pathLength="100"
              strokeDasharray="100"
              strokeDashoffset={100 - timer.progress * 100}
              className="stroke-foreground"
            />
          </svg>
        )}
        <div className="flex flex-col gap-xs">
          <p className="text-caption text-muted-foreground">
            {timer.state ? (
              timer.phaseLabel
            ) : timer.connectionLost ? (
              m.tile_unavailable()
            ) : (
              <LoadingSkeleton label={m.tile_loading()} rows={1} className="w-2xl" />
            )}
          </p>
          <TimerDigits timer={timer} readout={widget} dataReadout={widget} />
        </div>
      </div>
      {!compact && (
        <p className="text-caption text-muted-foreground tabular-nums">
          {timer.state ? (
            m.pomodoro_today({ count: timer.state.completedFocusToday })
          ) : (
            <LoadingSkeleton label={m.tile_loading()} rows={1} className="w-2xl" />
          )}
        </p>
      )}
      <div className="flex flex-wrap gap-xs">
        <RegistryButton
          label={tag && timer.primaryAction === 'start' ? m.pomodoro_start_tagged() : timer.primaryLabel}
          action={() => timer.act(timer.primaryAction)}
          disabled={disabled}
        />
        {!compact && timer.state?.phase !== 'idle' && timer.state !== undefined && (
          <>
            <RegistryButton secondary label={m.pomodoro_skip()} action={timer.skip} disabled={disabled} />
            <RegistryButton secondary label={m.pomodoro_stop()} action={timer.stop} disabled={disabled} />
          </>
        )}
      </div>
      {timer.error && (
        <p role="alert" className="text-caption text-danger">
          {m.pomodoro_error()}
        </p>
      )}
      {footer && (
        <p className="border-t border-dashed border-border pt-md text-caption text-muted-foreground tabular-nums">
          {footer}
        </p>
      )}
    </Panel>
  );
}

// The total as the timer reads it: a fractional preset (the e2e fake runs 0.1 minutes) printed "0.1:00".
function clock(ms: number) {
  const total = Math.round(ms / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function InstrumentTimer({
  timer,
  disabled,
  tag,
  footer,
}: {
  timer: ReturnType<typeof usePomodoro>;
  disabled: boolean;
  tag?: string;
  footer?: ReactNode;
}) {
  const dialRef = useRef<HTMLDivElement>(null);
  const hitRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ raw: number; lastAngle: number } | null>(null);
  const [draft, setDraft] = useState<{ baseFocus: number; minutes: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const idle = timer.state?.phase === 'idle';
  const setting = idle && timer.state !== undefined;
  const baseFocus = timer.state?.settings.focusMinutes ?? 0;
  const chosen = setting && draft && draft.baseFocus === baseFocus ? draft.minutes : null;
  const displayMinutes = chosen ?? baseFocus;
  const custom = chosen !== null && chosen !== baseFocus;
  const part = setting ? dialProgress(displayMinutes) : timer.progress;
  const knobAngle = part * 2 * Math.PI;
  const knobStyle = {
    left: `${50 + 46 * Math.sin(knobAngle)}%`,
    top: `${50 - 46 * Math.cos(knobAngle)}%`,
  };

  useEffect(() => {
    const dial = dialRef.current;
    const hit = hitRef.current;
    if (!setting || !dial || !hit) return;
    // Only the ring band takes pointer events so the middle of the dial lets the page scroll.
    const updateClip = () => {
      const c = hit.offsetWidth / 2;
      const r = dial.offsetWidth * 0.46;
      const circle = (rad: number) =>
        `M ${c - rad} ${c} a ${rad} ${rad} 0 1 0 ${2 * rad} 0 a ${rad} ${rad} 0 1 0 ${-2 * rad} 0 Z`;
      if (c > 0 && r > 24) hit.style.clipPath = `path(evenodd, "${circle(r + 24)} ${circle(r - 24)}")`;
    };
    updateClip();
    const observer = new ResizeObserver(updateClip);
    observer.observe(dial);
    observer.observe(hit);
    return () => observer.disconnect();
  }, [setting]);

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || disabled || !setting || !dialRef.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    const angle = pointerAngle(event.clientX, event.clientY, dialRef.current.getBoundingClientRect());
    const raw = startDialDrag(displayMinutes, angle);
    dragRef.current = { raw, lastAngle: angle };
    setDraft({ baseFocus, minutes: snapDialMinutes(raw) });
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!dragRef.current || !dialRef.current || !setting) return;
    const angle = pointerAngle(event.clientX, event.clientY, dialRef.current.getBoundingClientRect());
    const raw = stepDialDrag(dragRef.current.raw, dragRef.current.lastAngle, angle);
    dragRef.current = { raw, lastAngle: angle };
    setDraft({ baseFocus, minutes: snapDialMinutes(raw) });
  }

  function endDrag() {
    dragRef.current = null;
    setDragging(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!setting || disabled) return;
    const next = dialKeyMinutes(displayMinutes, event.key);
    if (next === null) return;
    event.preventDefault();
    setDraft({ baseFocus, minutes: next });
  }

  async function handlePrimary() {
    if (setting && custom) {
      await timer.startFor(chosen);
      setDraft(null);
      return;
    }
    await timer.act(timer.primaryAction);
    if (timer.primaryAction === 'start') setDraft(null);
  }

  const caption = setting
    ? custom
      ? m.pomodoro_only_this_session({ usual: baseFocus })
      : m.pomodoro_next_session()
    : m.pomodoro_instrument_remaining({
        duration: clock(timer.state?.durationMs || baseFocus * 60_000),
      });

  const dialContent = (
    <>
      <svg viewBox="0 0 100 100" aria-hidden className="pomodoro-ring pointer-events-none size-full">
        <circle cx="50" cy="50" r="46" className="stroke-border" />
        {setting && <circle cx="50" cy="50" r="42" pathLength="100" className="instrument-dial-ticks" />}
        {setting && displayMinutes > 60 && <circle cx="50" cy="50" r="46" className="instrument-dial-lap" />}
        <circle
          cx="50"
          cy="50"
          r="46"
          pathLength="100"
          strokeDasharray="100"
          strokeDashoffset={100 - part * 100}
          className="stroke-foreground"
        />
      </svg>
      <div className="instrument-dial-center pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-xs">
        <TimerDigits timer={timer} readout overrideMs={setting ? displayMinutes * 60_000 : undefined} />
        <span className="text-caps text-muted-foreground">{caption}</span>
      </div>
      {setting && (
        <>
          <div
            ref={hitRef}
            role="presentation"
            className={`instrument-dial-hit ${dragging ? 'dragging' : ''}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          />
          <span aria-hidden className="instrument-dial-knob" style={knobStyle} />
        </>
      )}
    </>
  );

  return (
    <section aria-label={m.pomodoro_title()} className="flex flex-col items-center gap-lg">
      <div className="flex w-full items-center justify-between gap-sm">
        <h3 className="text-title">{m.pomodoro_title()}</h3>
        <span className="flex items-center gap-xs text-caption text-muted-foreground">
          {timer.phaseLabel}
          <PomodoroSettings settings={timer.state?.settings} />
        </span>
      </div>
      <progress aria-label={m.pomodoro_progress()} value={timer.progress} max={1} className="sr-only" />
      {setting ? (
        <div
          ref={dialRef}
          className="instrument-dial rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a circular dial wraps across twelve and spans multiple hours, which <input type="range"> cannot model
          role="slider"
          tabIndex={0}
          aria-label={m.pomodoro_dial_label()}
          aria-valuemin={DIAL_MIN_MINUTES}
          aria-valuemax={DIAL_MAX_MINUTES}
          aria-valuenow={clampDialMinutes(Math.round(displayMinutes))}
          aria-valuetext={m.pomodoro_dial_minutes({ minutes: displayMinutes })}
          onKeyDown={onKeyDown}
        >
          {dialContent}
        </div>
      ) : (
        <div ref={dialRef} className="instrument-dial rounded-full">
          {dialContent}
        </div>
      )}
      <div className="flex flex-wrap justify-center gap-xs">
        {timer.state?.phase !== 'idle' && timer.state && (
          <>
            <RegistryButton secondary label={m.pomodoro_skip()} action={timer.skip} disabled={disabled} />
            <RegistryButton secondary label={m.pomodoro_stop()} action={timer.stop} disabled={disabled} />
          </>
        )}
        <RegistryButton
          label={tag && timer.primaryAction === 'start' ? m.pomodoro_start_tagged() : timer.primaryLabel}
          action={handlePrimary}
          disabled={disabled}
        />
      </div>
      <p className="w-full max-w-popover-sm text-center text-caps text-muted-foreground">
        {timer.state ? (
          m.pomodoro_today({ count: timer.state.completedFocusToday })
        ) : (
          <LoadingSkeleton label={m.tile_loading()} rows={1} className="w-full" />
        )}
      </p>
      {footer && <p className="text-caps text-muted-foreground">{footer}</p>}
      {timer.error && (
        <p role="alert" className="text-caption text-danger">
          {m.pomodoro_error()}
        </p>
      )}
    </section>
  );
}

/** Accessible rolling `MM:SS` readout shared across full, instrument, and Medio Pomodoro views. */
export function TimerDigits({
  timer,
  readout = false,
  dataReadout = false,
  overrideMs,
}: {
  timer: ReturnType<typeof usePomodoro>;
  readout?: boolean;
  dataReadout?: boolean;
  overrideMs?: number;
}) {
  const overrideSeconds = overrideMs !== undefined ? Math.round(overrideMs / 1000) : undefined;
  const minutes = overrideSeconds !== undefined ? Math.floor(overrideSeconds / 60) : timer.minutes;
  const seconds = overrideSeconds !== undefined ? overrideSeconds % 60 : timer.seconds;
  const time = overrideMs !== undefined ? clock(overrideMs) : timer.time;
  return (
    <p
      role="timer"
      aria-label={m.pomodoro_remaining()}
      data-readout={dataReadout ? '' : undefined}
      className={readout ? 'text-readout' : 'text-display tabular-nums'}
    >
      <span className="sr-only">{time}</span>
      <span aria-hidden className="select-none">
        {/* Digits mount with the first real value, so arriving at the page is not a change they roll for. */}
        {timer.state ? (
          <>
            <NumberRoll
              value={minutes}
              format={{ minimumIntegerDigits: 2, useGrouping: false }}
              locales="it"
              direction="down"
            />
            :
            <NumberRoll
              value={seconds}
              format={{ minimumIntegerDigits: 2, useGrouping: false }}
              locales="it"
              direction="down"
            />
          </>
        ) : (
          <span className="invisible">{time}</span>
        )}
      </span>
    </p>
  );
}
