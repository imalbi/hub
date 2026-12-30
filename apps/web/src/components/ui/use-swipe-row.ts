// Hairline UI · swipe-actions · MIT License
// Copyright (c) 2026 Hairline UI · https://hairlineui.com/license#components

'use client';

import * as React from 'react';
import { projectInertia, rubberBand, softenVelocity } from './ui-interaction-motion.ts';

/*
 * The swipe row's engine (trailing side only: always swipe left). The row's face slides over one
 * full-height action cell moved by transform only. Past 62% of the row the action arms: it takes
 * the whole space, its icon rides the face's edge, and letting go there runs it; pulling back
 * 24 px disarms it. Gestures starting in the first 24 px from the left edge of the screen are
 * ignored so iOS can handle back navigation.
 *
 * Drags, trackpad swipes and releases write transforms straight to the elements. One frame loop
 * runs the spring and the arming, and sleeps when both are still. Nothing renders through React
 * until a row opens, closes or commits.
 */

type Options = {
  cellWidth: number;
  reduced: boolean;
  disabled: boolean;
  /** Released while armed: run the trailing action. */
  onFull: () => void;
};

type Sim = {
  x: number;
  v: number;
  target: number;
  spring: 'none' | 'settle' | 'out';
  arm: number;
  armTarget: number;
  armed: boolean;
  width: number;
  last: number;
  done: (() => void) | null;
  moving: boolean;
};

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const STEP = 1 / 240;
const EDGE_GUARD_PX = 24;
const ARM_CANCEL_PX = 24;
const THRESHOLD_RATIO = 0.62;
const SLOP_PX = 7;

// One open row at a time, as in a mail list: opening one closes the others.
const openRows = new Set<() => void>();

export function useSwipeRow(options: Options) {
  const opts = React.useRef(options);
  React.useLayoutEffect(() => {
    opts.current = options;
  });
  const surface = React.useRef<HTMLElement>(null);
  const front = React.useRef<HTMLDivElement>(null);
  const cell = React.useRef<HTMLElement | null>(null);
  const face = React.useRef<HTMLElement | null>(null);
  const faceWidth = React.useRef(0);
  const sim = React.useRef<Sim>({
    x: 0,
    v: 0,
    target: 0,
    spring: 'none',
    arm: 0,
    armTarget: 0,
    armed: false,
    width: 0,
    last: 0,
    done: null,
    moving: false,
  });
  const frame = React.useRef(0);
  const [open, setOpen] = React.useState(false);
  const openRef = React.useRef(false);
  const closeOthers = React.useRef<() => void>(() => {});

  const width = React.useCallback(() => {
    const s = sim.current;
    if (!s.width) s.width = surface.current?.offsetWidth ?? 0;
    return s.width;
  }, []);
  const threshold = React.useCallback(() => {
    const w = width();
    const min = opts.current.cellWidth + 40;
    return clamp(w * THRESHOLD_RATIO, min, Math.max(min, w - 32));
  }, [width]);

  const paint = React.useCallback(() => {
    const s = sim.current;
    const W = width();
    const A = opts.current.cellWidth;
    if (front.current) front.current.style.transform = `translate3d(${s.x}px,0,0)`;
    // Mark the row while it's off its rest, so affordances can stand down until it's back.
    const moving = Math.abs(s.x) > 0.5;
    if (surface.current && moving !== s.moving) {
      s.moving = moving;
      surface.current.toggleAttribute('data-moving', moving);
    }
    const reveal = Math.max(0, -s.x);
    const cellEl = cell.current;
    if (!cellEl) return;
    const inner = W - reveal;
    cellEl.style.transform = `translate3d(${inner}px,0,0)`;
    cellEl.style.zIndex = String(s.arm > 0.01 ? 20 : 1);
    // Closed, the cell sits on the row's edge; at fractional scale its colour can bleed as a 1px sliver.
    cellEl.style.visibility = reveal > 0.5 || s.arm > 0.01 ? '' : 'hidden';
    const faceEl = face.current;
    if (faceEl) {
      // Measured once per label change, so painting never reads layout mid-frame.
      if (!faceWidth.current) faceWidth.current = faceEl.offsetWidth || A * 0.6;
      const fw = faceWidth.current;
      const centre = lerp(reveal / 2, Math.min(reveal / 2, A / 2), s.arm);
      const x = centre - fw / 2;
      const p = clamp((reveal - 18) / (A * 0.62), 0, 1);
      faceEl.style.transform = `translate3d(${x}px,0,0) scale(${0.72 + 0.28 * p})`;
      faceEl.style.opacity = String(p);
    }
  }, [width]);

  const tickRef = React.useRef<(now: number) => void>(() => {});
  const tick = React.useCallback(
    (now: number) => {
      frame.current = 0;
      const s = sim.current;
      const dt = s.last ? Math.min(0.05, (now - s.last) / 1000) : 1 / 60;
      s.last = now;
      let moving = false;
      if (s.spring !== 'none') {
        // Opening overshoots slightly outward; closing and leaving are critically damped and never cross zero.
        const k = 520;
        const c = s.spring === 'out' || s.target === 0 ? 46 : 36;
        const side = Math.sign(s.x);
        for (let t = 0; t < dt - 1e-6; t += STEP) {
          const h = Math.min(STEP, dt - t);
          s.v += (-k * (s.x - s.target) - c * s.v) * h;
          s.x += s.v * h;
          if (s.target === 0 && side !== 0 && Math.sign(s.x) !== side) {
            s.x = 0;
            s.v = 0;
          }
        }
        if (Math.abs(s.x - s.target) < 0.4 && Math.abs(s.v) < 8) {
          s.x = s.target;
          s.v = 0;
          s.spring = 'none';
          const done = s.done;
          s.done = null;
          done?.();
        } else {
          moving = true;
        }
      }
      const ka = 1 - Math.exp(-dt / 0.06);
      s.arm += (s.armTarget - s.arm) * ka;
      if (Math.abs(s.armTarget - s.arm) < 0.002) s.arm = s.armTarget;
      else moving = true;
      paint();
      if (moving) frame.current = requestAnimationFrame(tickRef.current);
      else s.last = 0;
    },
    [paint],
  );
  React.useLayoutEffect(() => {
    tickRef.current = tick;
  });

  const kick = React.useCallback(() => {
    if (!frame.current) frame.current = requestAnimationFrame(tick);
  }, [tick]);

  const setOpenState = React.useCallback((next: boolean) => {
    if (openRef.current === next) return;
    openRef.current = next;
    setOpen(next);
    if (next) {
      openRows.forEach((closeRow) => {
        if (closeRow !== closeOthers.current) closeRow();
      });
      openRows.add(closeOthers.current);
    } else {
      openRows.delete(closeOthers.current);
    }
  }, []);

  /** Spring to a resting place: 0 (closed) or -cellWidth (open). */
  const settle = React.useCallback(
    (target: number, velocity = 0) => {
      const s = sim.current;
      s.target = target;
      s.armTarget = 0;
      s.armed = false;
      setOpenState(target < 0);
      if (opts.current.reduced) {
        s.x = target;
        s.v = 0;
        s.arm = 0;
        s.spring = 'none';
        paint();
        return;
      }
      s.v = velocity;
      s.spring = 'settle';
      kick();
    },
    [kick, paint, setOpenState],
  );

  const close = React.useCallback(() => settle(0), [settle]);
  React.useLayoutEffect(() => {
    closeOthers.current = close;
  });

  /** The action takes the whole row and the face slides off; resolves once it's gone. */
  const commit = React.useCallback(
    () =>
      new Promise<void>((resolve) => {
        const s = sim.current;
        s.armTarget = 1;
        s.target = -(width() + 2);
        setOpenState(false);
        if (opts.current.reduced) {
          s.x = s.target;
          s.arm = 1;
          s.spring = 'none';
          paint();
          resolve();
          return;
        }
        s.spring = 'out';
        s.done = resolve;
        kick();
      }),
    [kick, paint, setOpenState, width],
  );

  /** Bring the face back after a commit (the action failed, or it doesn't remove the row). */
  const restore = React.useCallback(() => {
    sim.current.armed = false;
    settle(0);
  }, [settle]);

  const remeasure = React.useCallback(() => {
    faceWidth.current = 0;
    paint();
  }, [paint]);

  // Pointer and trackpad gestures.
  React.useEffect(() => {
    const el = surface.current;
    if (!el) return;
    const s = sim.current;
    let drag: {
      id: number;
      x: number;
      y: number;
      origin: number;
      started: boolean;
      samples: { x: number; t: number }[];
    } | null = null;
    let quiet: ReturnType<typeof setTimeout> | null = null;
    let wheelV = 0;
    let wheelT = 0;
    let suppress = false;

    const follow = (raw: number) => {
      const W = width();
      const limit = opts.current.cellWidth;
      let x: number;
      if (raw >= 0) {
        x = rubberBand(raw, 80, 0.4);
      } else {
        const r = Math.abs(raw);
        x = -(r <= limit ? r : limit + rubberBand(r - limit, W || 320));
      }
      s.x = x;
      // Arm past 62% of the row based on finger travel (rubber-band keeps visual travel unreachable on a 375 px screen),
      // and disarm after pulling back 24 px so the boundary doesn't flicker.
      const travel = Math.max(0, -raw);
      const T = threshold();
      if (raw < 0 && !s.armed && travel >= T) {
        s.armed = true;
        s.armTarget = 1;
        const canVibrate = drag && 'vibrate' in navigator;
        try {
          if (canVibrate) navigator.vibrate(6);
        } catch {
          // Vibration can be blocked before user activation.
        }
      } else if (s.armed && (raw >= 0 || travel < T - ARM_CANCEL_PX)) {
        s.armed = false;
        s.armTarget = 0;
      }
      if (s.arm !== s.armTarget) kick();
      else paint();
    };

    const release = (velocity: number) => {
      if (s.armed) {
        s.armed = false;
        opts.current.onFull();
        return;
      }
      if (s.x >= 0) {
        settle(0, softenVelocity(velocity * 1000, s.x, 8));
        return;
      }
      const reveal = Math.abs(s.x);
      const R = opts.current.cellWidth;
      const vPx = velocity * 1000;
      const outwardV = -vPx;
      const inwardV = vPx;

      // Projected travel based on flick velocity (120ms of inertia).
      const projected = projectInertia(reveal, outwardV / 1000, 0.12);
      const flung = outwardV > 400 && projected > R * 0.4;
      const shouldOpen = inwardV < 300 && (projected > R * 0.5 || (reveal > R * 0.35 && outwardV > 150));

      if (shouldOpen || flung) {
        settle(-R, vPx);
      } else {
        settle(0, softenVelocity(vPx, s.x, 8));
      }
    };

    const down = (e: PointerEvent) => {
      suppress = false;
      if (opts.current.disabled || e.button !== 0 || !e.isPrimary) return;
      if (e.clientX < EDGE_GUARD_PX) return;
      if (s.spring === 'out') return;
      s.width = surface.current?.offsetWidth ?? 0;
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      s.spring = 'none';
      s.v = 0;
      drag = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        origin: s.x,
        started: false,
        samples: [{ x: e.clientX, t: e.timeStamp }],
      };
    };
    const move = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.started) {
        if (Math.abs(dx) < SLOP_PX && Math.abs(dy) < SLOP_PX) return;
        // Mostly vertical: it's a scroll, not a swipe.
        if (Math.abs(dy) > Math.abs(dx)) {
          drag = null;
          if (s.x !== 0 || s.arm) settle(openRef.current ? -opts.current.cellWidth : 0);
          return;
        }
        drag.started = true;
        // Compensate slop so drag originates seamlessly with zero initial jump, and clear accidental drag selection.
        drag.x = e.clientX;
        drag.y = e.clientY;
        window.getSelection()?.removeAllRanges();
        el.setPointerCapture(e.pointerId);
      }
      drag.samples.push({ x: e.clientX, t: e.timeStamp });
      while (drag.samples.length > 2 && e.timeStamp - drag.samples[0].t > 90) drag.samples.shift();
      follow(drag.origin + (e.clientX - drag.x));
    };
    const up = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      if (!d.started) {
        // A tap on an open row's face closes it instead of opening whatever is under it.
        if (openRef.current && e.target instanceof Node && front.current?.contains(e.target)) {
          suppress = true;
          close();
        } else if (s.x !== 0 && !openRef.current) {
          settle(0);
        }
        return;
      }
      suppress = true;
      const first = d.samples[0];
      const last = d.samples[d.samples.length - 1];
      const fresh = e.timeStamp - last.t < 80 && last.t > first.t;
      release(fresh ? (last.x - first.x) / (last.t - first.t) : 0);
    };
    const cancel = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      settle(openRef.current ? -opts.current.cellWidth : 0);
    };
    const click = (e: MouseEvent) => {
      if (!suppress) return;
      suppress = false;
      e.preventDefault();
      e.stopPropagation();
    };
    // Two-finger swipes on a trackpad move the row too; vertical scrolling is left to the page.
    const wheel = (e: WheelEvent) => {
      if (opts.current.disabled || s.spring === 'out' || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      e.preventDefault();
      if (!quiet) {
        s.width = surface.current?.offsetWidth ?? 0;
        cancelAnimationFrame(frame.current);
        frame.current = 0;
        s.spring = 'none';
        s.v = 0;
      } else {
        clearTimeout(quiet);
      }
      const now = e.timeStamp;
      const dt = Math.max(8, now - wheelT);
      wheelV = wheelV * 0.6 + (-e.deltaX / dt) * 0.4;
      wheelT = now;
      follow(s.x - e.deltaX);
      quiet = setTimeout(() => {
        quiet = null;
        release(wheelV);
        wheelV = 0;
      }, 110);
    };
    const away = (e: PointerEvent) => {
      if (openRef.current && e.target instanceof Node && !el.contains(e.target)) close();
    };
    const keydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && openRef.current) {
        e.preventDefault();
        close();
      }
    };
    const resize = new ResizeObserver(() => {
      s.width = el.offsetWidth;
      faceWidth.current = 0;
      if (openRef.current) s.x = -opts.current.cellWidth;
      paint();
    });
    resize.observe(el);
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', cancel);
    el.addEventListener('click', click, true);
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('keydown', keydown);
    document.addEventListener('pointerdown', away);
    paint();
    const closeMine = closeOthers.current;
    return () => {
      if (quiet) clearTimeout(quiet);
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      resize.disconnect();
      openRows.delete(closeMine);
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
      el.removeEventListener('click', click, true);
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('keydown', keydown);
      document.removeEventListener('pointerdown', away);
    };
  }, [close, kick, paint, settle, threshold, width]);

  const attachSurface = React.useCallback((el: HTMLElement | null) => {
    surface.current = el;
  }, []);
  const attachFront = React.useCallback((el: HTMLDivElement | null) => {
    front.current = el;
  }, []);
  const attachCell = React.useCallback((el: HTMLElement | null) => {
    cell.current = el;
  }, []);
  const attachFace = React.useCallback((el: HTMLElement | null) => {
    face.current = el;
  }, []);

  return {
    attachSurface,
    attachFront,
    attachCell,
    attachFace,
    open,
    close,
    commit,
    restore,
    remeasure,
  };
}
