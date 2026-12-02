// Hairline UI · toast-stack · MIT License
// Copyright (c) 2026 Hairline UI · https://hairlineui.com/license#components

'use client';

import * as React from 'react';
import { createPortal } from 'react-dom';
import { XIcon } from '@phosphor-icons/react';
import { TextMorph } from './text-morph.tsx';
import {
  createSpring,
  INTERACTION_FOCUS,
  INTERACTION_PRESS,
  projectInertia,
  rubberBand,
  useInteractionReducedMotion,
} from './ui-interaction-motion.ts';

/* ─────────────────────────────────────────────────────────
 * TOAST STACK: notifications with continuous squircle craft
 *
 *   squircle   concentric Figma superellipse curves for the card
 *              and icon tile with hairline specular lighting
 *   motion     smooth delayed spring arrival for the icon tile,
 *              self-drawing vector glyphs, and settle micro-bump
 *   stack      three peek out behind the newest; hover or focus
 *              fans them out into a list at measured heights
 *   clean      zero bottom borders or progress bars; pristine
 *   promise    one toast from start to finish: spinner, letter-by-
 *              letter title morphing, self-drawing check or shake
 *   swipe      frictionless swipe-to-dismiss with kinetic inertia
 *
 * Call toast() from anywhere; render <Toaster /> once.
 * ───────────────────────────────────────────────────────── */

export type ToastType = 'default' | 'success' | 'error' | 'warning' | 'info' | 'loading';
export type ToastPosition = 'bottom-right' | 'bottom-center' | 'bottom-left' | 'top-right' | 'top-center' | 'top-left';

export interface ToastAction {
  label: string;
  /** Accessible name when the visible label is generic (e.g. "Annulla"). */
  ariaLabel?: string;
  onClick: () => void;
}

export interface ToastOptions {
  description?: React.ReactNode;
  type?: ToastType;
  /** How long it stays (ms). Loading toasts stay until they settle. */
  duration?: number;
  action?: ToastAction;
  /** Whether a close button is shown. Defaults to true. */
  dismissible?: boolean;
  /** Reuse an id to update a toast in place. */
  id?: string;
}

export type ToastPromiseMessages<T> = {
  loading: React.ReactNode;
  success: React.ReactNode | ((data: T) => React.ReactNode);
  error: React.ReactNode | ((error: unknown) => React.ReactNode);
  description?: React.ReactNode;
};

interface ToastData extends ToastOptions {
  id: string;
  title: React.ReactNode;
  type: ToastType;
  duration: number;
  dismissible: boolean;
  /** Bumped when it changes, so its timer restarts. */
  version: number;
  dismissed: boolean;
  /** Topmost open modal <dialog> at the time this toast was posted, if any. */
  hostDialog: HTMLDialogElement | null;
}

/* ── Concentric Squircle Geometry (rem, scaled to the active root size) ── */

const PADDING_REM = 0.625;
const TILE_REM = 2.25;
const TILE_RADIUS_REM = 0.6875;
const CARD_RADIUS_REM = TILE_RADIUS_REM + PADDING_REM;
const GAP_REM = 0.625;
const PEEK_REM = 0.6875;

function toRadians(degrees: number) {
  return (degrees * Math.PI) / 180;
}

export function squirclePath(width: number, height: number, radius: number, smoothing = 0.9): string {
  if (width <= 0 || height <= 0) return '';
  const maxRadius = Math.min(width, height) / 2;
  const cornerRadius = Math.min(radius, maxRadius);
  const cornerSmoothing = Math.min(Math.max(smoothing, 0), 1);

  const budget = maxRadius;
  let p = (1 + cornerSmoothing) * cornerRadius;
  p = Math.min(p, budget);

  const arcMeasure = 90 * (1 - cornerSmoothing);
  const arcSectionLength = Math.sin(toRadians(arcMeasure / 2)) * cornerRadius * Math.SQRT2;
  const angleAlpha = (90 - arcMeasure) / 2;
  const p3ToP4Distance = cornerRadius * Math.tan(toRadians(angleAlpha / 2));
  const angleBeta = 45 * cornerSmoothing;
  const c = p3ToP4Distance * Math.cos(toRadians(angleBeta));
  const d = c * Math.tan(toRadians(angleBeta));
  const b = (p - arcSectionLength - c - d) / 3;
  const a = 2 * b;

  const r = (val: number) => val.toFixed(3);

  const tr = cornerRadius
    ? `c ${r(a)} 0 ${r(a + b)} 0 ${r(a + b + c)} ${r(d)} a ${r(cornerRadius)} ${r(cornerRadius)} 0 0 1 ${r(arcSectionLength)} ${r(arcSectionLength)} c ${r(d)} ${r(c)} ${r(d)} ${r(b + c)} ${r(d)} ${r(a + b + c)}`
    : `l ${r(p)} 0`;

  const br = cornerRadius
    ? `c 0 ${r(a)} 0 ${r(a + b)} ${r(-d)} ${r(a + b + c)} a ${r(cornerRadius)} ${r(cornerRadius)} 0 0 1 ${r(-arcSectionLength)} ${r(arcSectionLength)} c ${r(-c)} ${r(d)} ${r(-(b + c))} ${r(d)} ${r(-(a + b + c))} ${r(d)}`
    : `l 0 ${r(p)}`;

  const bl = cornerRadius
    ? `c ${r(-a)} 0 ${r(-(a + b))} 0 ${r(-(a + b + c))} ${r(-d)} a ${r(cornerRadius)} ${r(cornerRadius)} 0 0 1 ${r(-arcSectionLength)} ${r(-arcSectionLength)} c ${r(-d)} ${r(-c)} ${r(-d)} ${r(-(b + c))} ${r(-d)} ${r(-(a + b + c))}`
    : `l ${r(-p)} 0`;

  const tl = cornerRadius
    ? `c 0 ${r(-a)} 0 ${r(-(a + b))} ${r(d)} ${r(-(a + b + c))} a ${r(cornerRadius)} ${r(cornerRadius)} 0 0 1 ${r(arcSectionLength)} ${r(-arcSectionLength)} c ${r(c)} ${r(-d)} ${r(b + c)} ${r(-d)} ${r(a + b + c)} ${r(-d)}`
    : `l 0 ${r(-p)}`;

  return `M ${r(width - p)} 0 ${tr} L ${r(width)} ${r(height - p)} ${br} L ${r(p)} ${r(height)} ${bl} L 0 ${r(p)} ${tl} Z`;
}

const TONES: Record<Exclude<ToastType, 'default'>, string> = {
  success: 'bg-success/15 text-success',
  error: 'bg-danger/15 text-danger',
  warning: 'bg-muted text-foreground',
  info: 'bg-accent/15 text-accent',
  loading: 'bg-muted text-muted-foreground',
};

/* ── Motion Springs & Timing ── */

const POP = { stiffness: 520, damping: 30 };
// critically damped, so the tile eases in smoothly without the glyph's bounce
const SETTLE = { stiffness: 320, damping: 36 };
const DRAW_MS = 300;
const DRAW_DELAY_MS = 100;
// the card enters first (~400ms), so the icon waits for most of it before smoothly blooming in
const ARRIVAL_MS = 320;
// a promise result waits for the spinner to leave, then the tile gives one soft bump
const LEAVE_MS = 140;
const BUMP_MS = 400;

/* ── The Store ── */

let toasts: ToastData[] = [];
let counter = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const DEFAULT_DURATION = 4000;

function upsert(title: React.ReactNode, options: ToastOptions = {}): string {
  const id = options.id ?? `t${++counter}`;
  const existing = toasts.find((t) => t.id === id);
  const type = options.type ?? 'default';
  const next: ToastData = {
    ...existing,
    ...options,
    id,
    title,
    type,
    action: options.action,
    description: options.description,
    duration: options.duration ?? (type === 'loading' ? Infinity : DEFAULT_DURATION),
    dismissible: options.dismissible ?? existing?.dismissible ?? true,
    version: (existing?.version ?? 0) + 1,
    dismissed: false,
    hostDialog: findOpenDialog(),
  };
  toasts = existing ? toasts.map((t) => (t.id === id ? next : t)) : [next, ...toasts];
  emit();
  return id;
}

export function toast(title: React.ReactNode, options?: ToastOptions) {
  return upsert(title, options);
}

toast.success = (title: React.ReactNode, options?: Omit<ToastOptions, 'type'>) =>
  upsert(title, { ...options, type: 'success' });
toast.error = (title: React.ReactNode, options?: Omit<ToastOptions, 'type'>) =>
  upsert(title, { ...options, type: 'error' });
toast.warning = (title: React.ReactNode, options?: Omit<ToastOptions, 'type'>) =>
  upsert(title, { ...options, type: 'warning' });
toast.info = (title: React.ReactNode, options?: Omit<ToastOptions, 'type'>) =>
  upsert(title, { ...options, type: 'info' });
toast.loading = (title: React.ReactNode, options?: Omit<ToastOptions, 'type'>) =>
  upsert(title, { ...options, type: 'loading' });

toast.promise = <T,>(
  task: Promise<T> | (() => Promise<T>),
  messages: ToastPromiseMessages<T>,
  options: ToastOptions = {},
) => {
  const id = upsert(messages.loading, {
    ...options,
    type: 'loading',
    description: messages.description,
    duration: Infinity,
  });
  const pending = typeof task === 'function' ? task() : task;
  pending
    .then((data) =>
      upsert(typeof messages.success === 'function' ? messages.success(data) : messages.success, {
        ...options,
        id,
        type: 'success',
        duration: options.duration,
      }),
    )
    .catch((error) =>
      upsert(typeof messages.error === 'function' ? messages.error(error) : messages.error, {
        ...options,
        id,
        type: 'error',
        duration: options.duration,
      }),
    );
  return pending;
};

toast.dismiss = (id?: string) => {
  toasts = toasts.map((t) => (id === undefined || t.id === id ? { ...t, dismissed: true } : t));
  emit();
};

const remove = (id: string) => {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const getToasts = () => toasts;
const EMPTY: ToastData[] = [];
const getNone = () => EMPTY;

/* ── Motion & Animation Constants ── */

const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
const THROW = 'cubic-bezier(0.34, 1.36, 0.64, 1)';

function rootRem() {
  if (typeof document === 'undefined') return 16;
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

/* ── Vector Glyphs with Stroke Animations ── */

/** A stroke that draws itself once, after `delay` ms. */
function Stroke({ d, delay, reduced }: { d: string; delay: number; reduced: boolean }) {
  const ref = React.useRef<SVGPathElement>(null);
  React.useLayoutEffect(() => {
    if (reduced) return;
    ref.current?.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], {
      duration: DRAW_MS,
      delay: DRAW_DELAY_MS + delay,
      easing: 'ease-out',
      fill: 'backwards',
    });
  }, [delay, reduced]);
  return <path ref={ref} d={d} pathLength={1} strokeDasharray={reduced ? undefined : 1} />;
}

function Glyph({ type, reduced, delay }: { type: ToastType; reduced: boolean; delay: number }) {
  if (type === 'loading') {
    return (
      <svg
        viewBox="0 0 24 24"
        className={`size-icon ${reduced ? '' : 'animate-spin motion-reduce:animate-none'}`}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.75}
        strokeLinecap="round"
      >
        <circle cx="12" cy="12" r="8" strokeOpacity={0.25} />
        <path d="M12 4a8 8 0 0 1 8 8" />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 24 24"
      className="size-icon"
      fill="none"
      stroke="currentColor"
      strokeWidth={3}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {type === 'success' && <Stroke d="M6 12.5l4 4 8-9" delay={delay} reduced={reduced} />}
      {type === 'error' && (
        <>
          <Stroke d="M7.5 7.5l9 9" delay={delay} reduced={reduced} />
          <Stroke d="M16.5 7.5l-9 9" delay={delay} reduced={reduced} />
        </>
      )}
      {type === 'warning' && (
        <>
          <Stroke d="M12 6v7" delay={delay} reduced={reduced} />
          <circle cx="12" cy="18" r="1.6" fill="currentColor" stroke="none" />
        </>
      )}
      {type === 'info' && (
        <>
          <circle cx="12" cy="6.25" r="1.6" fill="currentColor" stroke="none" />
          <Stroke d="M12 11v7" delay={delay} reduced={reduced} />
        </>
      )}
    </svg>
  );
}

/** One glyph inside the tile: it pops in on a spring after `delay` ms. */
function GlyphSlot({
  type,
  delay,
  reduced,
  slotRef,
}: {
  type: ToastType;
  delay: number;
  reduced: boolean;
  slotRef: React.RefObject<HTMLSpanElement | null>;
}) {
  React.useLayoutEffect(() => {
    const el = slotRef.current;
    if (!el || reduced) return;
    const write = () => {
      el.style.transform = `scale(${scale.get().toFixed(4)})`;
      el.style.opacity = Math.min(1, Math.max(0, (scale.get() - 0.4) / 0.6)).toFixed(3);
    };
    const scale = createSpring(0.4, POP, write, 0.002);
    write();
    const timer = window.setTimeout(() => scale.set(1), delay);
    return () => {
      window.clearTimeout(timer);
      scale.stop();
    };
  }, [delay, reduced, slotRef]);
  return (
    <span ref={slotRef} className="absolute inset-0 grid place-items-center">
      <Glyph type={type} reduced={reduced} delay={delay} />
    </span>
  );
}

function ToastIcon({ type, rem }: { type: Exclude<ToastType, 'default'>; rem: number }) {
  const reduced = useInteractionReducedMotion();
  const tileRef = React.useRef<HTMLSpanElement>(null);
  const slotRef = React.useRef<HTMLSpanElement>(null);
  // only the first icon waits for the toast to land; a promise swap animates right away
  const [arrivingType] = React.useState(type);
  // The glyph on show lags the type by the time the old one takes to leave.
  const [shown, setShown] = React.useState(type);
  const settled = shown !== arrivingType;
  const delay = settled ? 0 : ARRIVAL_MS;

  // The tile blooms in once, as the card lands.
  React.useLayoutEffect(() => {
    const tile = tileRef.current;
    if (!tile || reduced) return;
    const write = () => {
      const k = bloom.get();
      tile.style.transform = `scale(${(0.85 + 0.15 * k).toFixed(4)})`;
      tile.style.opacity = Math.min(1, k).toFixed(3);
    };
    const bloom = createSpring(0, SETTLE, write, 0.002);
    write();
    const timer = window.setTimeout(() => bloom.set(1), ARRIVAL_MS - 80);
    return () => {
      window.clearTimeout(timer);
      bloom.stop();
    };
  }, [reduced]);

  // A new type: the old glyph shrinks away, then the new one pops in and the tile gives one soft bump.
  React.useEffect(() => {
    if (type === shown) return;
    if (reduced) {
      const now = window.setTimeout(() => setShown(type), 0);
      return () => window.clearTimeout(now);
    }
    slotRef.current?.animate(
      [
        { transform: 'scale(1)', opacity: 1 },
        { transform: 'scale(0.5)', opacity: 0 },
      ],
      { duration: LEAVE_MS, easing: 'ease-in', fill: 'forwards' },
    );
    tileRef.current?.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(1.08)', offset: 0.4 }, { transform: 'scale(1)' }],
      { duration: BUMP_MS, delay: LEAVE_MS, easing: 'ease-out' },
    );
    const timer = window.setTimeout(() => setShown(type), LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [type, shown, reduced]);

  const tilePx = Math.round(TILE_REM * rem);
  const tileRadiusPx = TILE_RADIUS_REM * rem;
  const tileClip = `path('${squirclePath(tilePx, tilePx, tileRadiusPx, 1)}')`;

  return (
    <span
      ref={tileRef}
      aria-hidden="true"
      data-slot="toast-icon"
      style={{ width: tilePx, height: tilePx, clipPath: tileClip }}
      className={`relative shrink-0 transition-colors duration-200 motion-reduce:transition-none ${TONES[type]}`}
    >
      <GlyphSlot key={shown} slotRef={slotRef} type={shown} delay={delay} reduced={reduced} />
    </span>
  );
}

/* ── Card Component ── */

function ToastCard({
  data,
  index,
  expanded,
  frontHeight,
  height,
  offset,
  top,
  side,
  limit,
  paused,
  reduced,
  rem,
  dismissLabel,
  onHeight,
}: {
  data: ToastData;
  index: number;
  expanded: boolean;
  frontHeight: number;
  height: number;
  offset: number;
  top: boolean;
  side: 'left' | 'right' | 'center';
  limit: number;
  paused: boolean;
  reduced: boolean;
  rem: number;
  dismissLabel: string;
  onHeight: (id: string, height: number | null) => void;
}) {
  const ref = React.useRef<HTMLLIElement>(null);
  const innerRef = React.useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = React.useState(reduced);
  const [drag, setDrag] = React.useState<{ x: number; active: boolean }>({ x: 0, active: false });
  const [exitX, setExitX] = React.useState(0);
  const [boxSize, setBoxSize] = React.useState({ width: 0, height: 0 });
  const start = React.useRef<{ x: number; t: number } | null>(null);
  const leaving = data.dismissed;
  const sign = top ? 1 : -1;
  const peekPx = PEEK_REM * rem;
  const paddingPx = PADDING_REM * rem;
  const cardRadiusPx = CARD_RADIUS_REM * rem;

  // Mount animation frame
  React.useEffect(() => {
    if (mounted) return;
    let inner = 0;
    const outer = requestAnimationFrame(() => (inner = requestAnimationFrame(() => setMounted(true))));
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [mounted]);

  React.useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const measure = () => {
      onHeight(data.id, el.offsetHeight);
      setBoxSize((prev) =>
        prev.width === el.offsetWidth && prev.height === el.offsetHeight
          ? prev
          : { width: el.offsetWidth, height: el.offsetHeight },
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
      onHeight(data.id, null);
    };
  }, [data.id, onHeight]);

  // Auto-dismiss timer (paused when hovered, focused, or tab hidden)
  React.useEffect(() => {
    if (data.type === 'loading' || data.duration === Infinity || paused || leaving) return;
    const t = window.setTimeout(() => toast.dismiss(data.id), data.duration);
    return () => window.clearTimeout(t);
  }, [data.id, data.duration, data.type, data.version, paused, leaving]);

  // Leaving animation
  React.useEffect(() => {
    if (!leaving) return;
    const t = window.setTimeout(() => remove(data.id), reduced ? 0 : 340);
    return () => window.clearTimeout(t);
  }, [leaving, data.id, reduced]);

  // Small failure shake
  const lastType = React.useRef(data.type);
  React.useEffect(() => {
    if (data.type === 'error' && lastType.current !== 'error' && !reduced) {
      innerRef.current?.animate(
        [
          { transform: 'none' },
          { transform: 'translateX(-5px)' },
          { transform: 'translateX(5px)' },
          { transform: 'translateX(-3px)' },
          { transform: 'translateX(2px)' },
          { transform: 'none' },
        ],
        { duration: 400, easing: 'ease-out' },
      );
    }
    lastType.current = data.type;
  }, [data.type, reduced]);

  const hiddenBehind = index >= limit;
  const scale = expanded || reduced ? 1 : Math.max(0.85, 1 - index * 0.05);
  const placed = expanded ? sign * offset : sign * index * peekPx;
  const y = !mounted ? -sign * (frontHeight + 28) : leaving && !exitX ? placed - sign * 14 : placed;
  const x = leaving ? exitX || 0 : drag.x;
  const opacity = !mounted || leaving || hiddenBehind ? 0 : 1;
  const transform = `translate3d(${x}px, ${y}px, 0) scale(${leaving && !exitX ? scale * 0.95 : scale})`;
  const cardHeight = height ? (!expanded && index > 0 && frontHeight ? frontHeight : height) : undefined;

  // Kinetic swipe-to-dismiss handlers with rational rubber-banding
  const onPointerDown = (e: React.PointerEvent<HTMLLIElement>) => {
    if (e.target instanceof Element && e.target.closest('button')) return;
    start.current = { x: e.clientX, t: e.timeStamp };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ x: 0, active: true });
  };

  const onPointerMove = (e: React.PointerEvent<HTMLLIElement>) => {
    if (!start.current) return;
    const dx = e.clientX - start.current.x;
    const toward = side === 'left' ? -1 : 1;
    const movingOut = dx * toward > 0 || side === 'center';
    const adjusted = movingOut ? dx : rubberBand(dx, 360, 0.45);
    setDrag({ x: adjusted, active: true });
  };

  const onPointerUp = (e: React.PointerEvent<HTMLLIElement>) => {
    if (!start.current) return;
    const dx = e.clientX - start.current.x;
    const dt = Math.max(1, e.timeStamp - start.current.t);
    const velocity = dx / dt;
    start.current = null;
    const projected = projectInertia(dx, velocity, 0.12);

    if (Math.abs(projected) > 80 || Math.abs(dx) > 100 || (Math.abs(velocity) > 0.45 && Math.abs(dx) > 20)) {
      setExitX(Math.sign(dx || velocity) * ((ref.current?.offsetWidth ?? 360) + 50));
      toast.dismiss(data.id);
    }
    setDrag({ x: 0, active: false });
  };

  // Squircle continuous path for card
  const outline =
    boxSize.width > 0 && boxSize.height > 0 ? squirclePath(boxSize.width, boxSize.height, cardRadiusPx, 1) : null;

  return (
    <li
      ref={ref}
      data-toast={data.id}
      role={data.type === 'error' ? 'alert' : 'status'}
      aria-live={data.type === 'error' ? 'assertive' : 'polite'}
      aria-atomic="true"
      aria-hidden={hiddenBehind && !expanded ? true : undefined}
      tabIndex={-1}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      className={`group/toast pointer-events-auto absolute inset-x-0 touch-pan-y outline-none select-none ${
        top ? 'top-0 origin-bottom' : 'bottom-0 origin-top'
      }`}
      style={{
        zIndex: 100 - index,
        transform,
        opacity,
        filter: !mounted || (leaving && !exitX) ? 'blur(6px)' : 'none',
        transition: reduced
          ? 'none'
          : drag.active
            ? 'none'
            : `transform ${leaving ? 340 : 520}ms ${mounted && !leaving && index === 0 ? THROW : EASE}, opacity ${
                leaving ? 220 : 360
              }ms ${EASE}, filter 360ms ${EASE}`,
      }}
    >
      <div
        className="relative h-full w-full [filter:drop-shadow(0_1px_2px_rgb(0_0_0/0.06))_drop-shadow(0_8px_20px_rgb(0_0_0/0.08))] dark:[filter:drop-shadow(0_1px_2px_rgb(0_0_0/0.35))_drop-shadow(0_8px_24px_rgb(0_0_0/0.45))]"
        style={{ height: cardHeight, transition: reduced ? 'none' : `height 420ms ${EASE}` }}
      >
        <div
          ref={innerRef}
          style={{
            padding: paddingPx,
            borderRadius: cardRadiusPx,
            clipPath: outline ? `path('${outline}')` : undefined,
          }}
          className="relative flex h-full items-center bg-surface text-foreground transition-colors duration-200 motion-reduce:transition-none"
        >
          {/* Concentric squircle 1px hairline border */}
          {outline ? (
            <svg
              aria-hidden="true"
              width={boxSize.width}
              height={boxSize.height}
              className="pointer-events-none absolute inset-0"
            >
              <path d={outline} fill="none" strokeWidth={2} className="stroke-border" />
            </svg>
          ) : (
            <div
              className="pointer-events-none absolute inset-0 shadow-[inset_0_0_0_1px_var(--border)]"
              style={{ borderRadius: cardRadiusPx }}
            />
          )}

          {/* Toast Content */}
          <div
            className="flex min-w-0 flex-1 items-center gap-sm transition-opacity duration-300 motion-reduce:transition-none"
            style={{ opacity: !expanded && index > 0 ? 0 : 1, transition: reduced ? 'none' : `opacity 260ms ${EASE}` }}
          >
            {data.type !== 'default' && <ToastIcon type={data.type} rem={rem} />}
            <div
              className={`flex min-h-[2.25rem] min-w-0 flex-1 flex-col justify-center ${
                data.type === 'default' ? 'pl-xs' : ''
              }`}
            >
              <div className="text-label font-semibold text-foreground">
                {typeof data.title === 'string' ? <TextMorph animateWidth={false}>{data.title}</TextMorph> : data.title}
              </div>
              {data.description && <div className="mt-3xs text-caption text-muted-foreground">{data.description}</div>}
            </div>
            {data.action && (
              <button
                type="button"
                aria-label={data.action.ariaLabel}
                onClick={() => {
                  const action = data.action;
                  toast.dismiss(data.id);
                  action?.onClick();
                }}
                className={`-my-3xs ml-2xs inline-flex h-xl shrink-0 cursor-pointer items-center rounded-md bg-muted px-sm text-caption font-semibold text-foreground hover:bg-border/60 ${INTERACTION_PRESS} ${INTERACTION_FOCUS}`}
              >
                {data.action.label}
              </button>
            )}
            {data.dismissible && (
              <button
                type="button"
                aria-label={dismissLabel}
                onClick={() => toast.dismiss(data.id)}
                className={`flex size-lg shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground opacity-75 transition-opacity hover:bg-muted hover:text-foreground hover:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none ${INTERACTION_FOCUS}`}
              >
                <XIcon className="size-icon-sm" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>
    </li>
  );
}

/* ── Top-layer modal host tracking ── */

function findOpenDialog(): HTMLDialogElement | null {
  if (typeof document === 'undefined') return null;
  const dialogs = document.querySelectorAll<HTMLDialogElement>('dialog[open]');
  return dialogs[dialogs.length - 1] ?? null;
}

/* ── Toaster Container ── */

export interface ToasterProps extends React.HTMLAttributes<HTMLElement> {
  position?: ToastPosition;
  /** How many show behind the newest when stacked. */
  visible?: number;
  /** Keyboard shortcut that moves focus to the toasts (with Alt). Defaults to 't'. */
  hotkey?: string;
  gap?: number;
  /** Accessible name of the toast region. */
  label: string;
  /** Accessible name of each toast's close button. */
  dismissLabel: string;
  /** Distance from the bottom edge of the viewport in px (used to clear the dock). */
  bottomOffset?: number;
}

export function Toaster({
  position = 'bottom-center',
  visible = 3,
  hotkey = 't',
  gap,
  label,
  dismissLabel,
  bottomOffset,
  className = '',
  style,
  ...props
}: ToasterProps) {
  const reduced = useInteractionReducedMotion();
  const list = React.useSyncExternalStore(subscribe, getToasts, getNone);
  const [heights, setHeights] = React.useState<Record<string, number>>({});
  const [hovered, setHovered] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  const [hidden, setHidden] = React.useState(
    () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  );
  const [rem, setRem] = React.useState(rootRem);
  const [, bumpHost] = React.useState(0);
  const regionRef = React.useRef<HTMLOListElement>(null);

  const shown = list.filter((t) => !t.dismissed);
  const frontId = shown[0]?.id;
  const desiredHost = shown[0]?.hostDialog ?? null;
  const modalHost = desiredHost && desiredHost.isConnected && desiredHost.hasAttribute('open') ? desiredHost : null;

  const top = position.startsWith('top');
  const side = position.endsWith('left') ? 'left' : position.endsWith('right') ? 'right' : 'center';
  const expanded = hovered || focused || reduced;
  const paused = hovered || focused || hidden;
  const gapPx = gap ?? GAP_REM * rem;
  const peekPx = PEEK_REM * rem;

  const onHeight = React.useCallback(
    (id: string, h: number | null) =>
      setHeights((m) => {
        if (h !== null) return m[id] === h ? m : { ...m, [id]: h };
        if (!(id in m)) return m;
        const next = { ...m };
        delete next[id];
        return next;
      }),
    [],
  );

  React.useEffect(() => {
    const onResize = () => setRem(rootRem());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  React.useEffect(() => {
    const onVisibility = () => setHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // Release the modal host if the dialog that owned this toast closes while the toast is still visible.
  React.useEffect(() => {
    if (!modalHost) return;
    const check = () => {
      if (!modalHost.isConnected || !modalHost.hasAttribute('open')) bumpHost((n) => n + 1);
    };
    const observer = new MutationObserver(check);
    observer.observe(modalHost, { attributes: true, attributeFilter: ['open'] });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [modalHost]);

  // A focused button that leaves with its toast never fires blur, which would pause the timers for good.
  React.useEffect(() => {
    if (!focused || regionRef.current?.contains(document.activeElement)) return;
    const timer = window.setTimeout(() => setFocused(false), 0);
    return () => window.clearTimeout(timer);
  }, [list, focused]);

  // Alt + T shortcut jumps to newest toast; Escape dismisses when no dialog or expanded dock owns it.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (hotkey && e.altKey && e.code === `Key${hotkey.toUpperCase()}`) {
        e.preventDefault();
        regionRef.current?.querySelector<HTMLElement>('li')?.focus();
        return;
      }
      if (e.key !== 'Escape' || e.defaultPrevented || !frontId) return;
      const inRegion = regionRef.current?.contains(document.activeElement) ?? false;
      if (inRegion) {
        const focusedId =
          e.target instanceof Element ? e.target.closest<HTMLElement>('[data-toast]')?.dataset.toast : undefined;
        toast.dismiss(focusedId ?? frontId);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (document.querySelector('dialog[open]') || document.querySelector('[data-desk-dock] [data-expanded]')) return;
      toast.dismiss(frontId);
      e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [hotkey, frontId]);

  const front = shown[0];
  const frontHeight = front ? (heights[front.id] ?? 0) : 0;

  const offsets: Record<string, number> = {};
  let acc = 0;
  for (const t of list) {
    offsets[t.id] = acc;
    if (!t.dismissed) acc += (heights[t.id] ?? 0) + gapPx;
  }
  const stackHeight = expanded
    ? Math.max(0, acc - gapPx)
    : frontHeight + Math.max(0, Math.min(shown.length - 1, visible - 1)) * peekPx;

  // Inside a modal <dialog> the dock sits behind the scrim, so pin to bottom-md centered below the dialog panel.
  const useBottomOffset = !top && !modalHost && bottomOffset !== undefined;

  const horizontalClass = modalHost
    ? 'inset-x-0 justify-center'
    : className
      ? className
      : side === 'left'
        ? 'left-md justify-start'
        : side === 'right'
          ? 'right-md justify-end'
          : 'inset-x-0 justify-center';

  const verticalStyle: React.CSSProperties = useBottomOffset
    ? {
        bottom: bottomOffset,
        transition: reduced ? 'none' : `bottom 240ms ${EASE}`,
      }
    : {};

  // Track pointer hover and focus via DOM listeners on the list element so <ol> carries no interactive props.
  React.useEffect(() => {
    const el = regionRef.current;
    if (!el) return;
    const onEnter = () => setHovered(true);
    const onLeave = () => setHovered(false);
    const onFocusIn = () => setFocused(true);
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget;
      if (!(next instanceof Node) || !el.contains(next)) setFocused(false);
    };
    el.addEventListener('pointerenter', onEnter);
    el.addEventListener('pointerleave', onLeave);
    el.addEventListener('focusin', onFocusIn);
    el.addEventListener('focusout', onFocusOut);
    return () => {
      el.removeEventListener('pointerenter', onEnter);
      el.removeEventListener('pointerleave', onLeave);
      el.removeEventListener('focusin', onFocusIn);
      el.removeEventListener('focusout', onFocusOut);
    };
  }, [modalHost]);

  const section = (
    <section
      aria-label={label}
      data-toast-region=""
      className={`pointer-events-none fixed z-50 flex ${top ? 'top-md' : useBottomOffset ? '' : 'bottom-md'} ${horizontalClass}`}
      style={{ ...verticalStyle, ...style }}
      {...props}
    >
      <ol
        ref={regionRef}
        tabIndex={-1}
        className={`relative w-popover-md max-w-[calc(100vw-2rem)] outline-none ${shown.length ? 'pointer-events-auto' : ''}`}
        style={{ height: stackHeight, transition: reduced ? 'none' : `height 420ms ${EASE}` }}
      >
        {list.map((t) => {
          const index = t.dismissed
            ? Math.max(
                0,
                shown.findIndex((s) => s.id === t.id),
              )
            : shown.indexOf(t);
          return (
            <ToastCard
              key={t.id}
              data={t}
              index={index < 0 ? 0 : index}
              expanded={expanded}
              frontHeight={frontHeight}
              height={heights[t.id] ?? 0}
              offset={offsets[t.id] ?? 0}
              top={top}
              side={side}
              limit={visible}
              paused={paused}
              reduced={reduced}
              rem={rem}
              dismissLabel={dismissLabel}
              onHeight={onHeight}
            />
          );
        })}
      </ol>
    </section>
  );

  return modalHost ? createPortal(section, modalHost) : section;
}

export default Toaster;
