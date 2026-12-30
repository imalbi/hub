// Hairline UI components, MIT License. Copyright (c) 2026 Hairline UI.
// https://hairlineui.com/license#components
'use client';

import * as React from 'react';
import { EASE_OUT } from './ui-interaction-motion.ts';

export type HoldStatus = 'idle' | 'holding' | 'pending' | 'success' | 'error';

export function useHoldConfirm(
  onConfirm: () => void | Promise<void>,
  duration: number,
  resetAfter: number,
  disabled: boolean,
  reduced: boolean,
) {
  const [status, setStatus] = React.useState<HoldStatus>('idle');
  const phase = React.useRef<HoldStatus>('idle');
  const progress = React.useRef<SVGCircleElement>(null);
  const animation = React.useRef<Animation | null>(null);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = React.useRef(false);
  const owner = React.useRef<string | null>(null);
  const alive = React.useRef(false);
  const action = React.useRef(onConfirm);
  React.useLayoutEffect(() => {
    action.current = onConfirm;
  });
  const setPhase = (next: HoldStatus) => {
    phase.current = next;
    setStatus(next);
  };
  const cancel = (source?: string) => {
    if (!held.current || (source && source !== owner.current)) return undefined;
    held.current = false;
    if (timer.current) clearTimeout(timer.current);
    const path = progress.current;
    const from = path ? getComputedStyle(path).strokeDashoffset : '1';
    animation.current?.cancel();
    if (path && !reduced)
      animation.current = path.animate([{ strokeDashoffset: from }, { strokeDashoffset: '1' }], {
        duration: 240,
        easing: EASE_OUT,
      });
    setPhase('idle');

    return undefined;
  };
  const begin = (source: string) => {
    if (disabled || held.current || !['idle', 'error'].includes(phase.current)) return undefined;
    if (resetTimer.current) clearTimeout(resetTimer.current);
    held.current = true;
    owner.current = source;
    setPhase('holding');
    animation.current?.cancel();
    if (progress.current)
      animation.current = progress.current.animate([{ strokeDashoffset: '1' }, { strokeDashoffset: '0' }], {
        duration,
        easing: 'linear',
        fill: 'forwards',
      });
    async function complete() {
      if (!held.current || !alive.current) return undefined;
      held.current = false;
      setPhase('pending');
      async function runAction() {
        try {
          await action.current();
          if (alive.current) setPhase('success');
        } catch {
          if (alive.current) setPhase('error');
        }
      }
      await runAction().finally(() => {
        animation.current?.cancel();
        if (alive.current && resetAfter > 0) resetTimer.current = setTimeout(() => setPhase('idle'), resetAfter);
      });

      return undefined;
    }
    timer.current = setTimeout(() => {
      void complete();
    }, duration);

    return undefined;
  };
  const cancelRef = React.useRef(cancel);
  React.useLayoutEffect(() => {
    cancelRef.current = cancel;
  });
  React.useEffect(() => {
    alive.current = true;
    const hidden = () => {
      if (document.hidden) cancelRef.current();
    };
    const blur = () => cancelRef.current();
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      alive.current = false;
      held.current = false;
      if (timer.current) clearTimeout(timer.current);
      if (resetTimer.current) clearTimeout(resetTimer.current);
      animation.current?.cancel();
      window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);
  React.useEffect(() => {
    if (reduced) cancelRef.current();
  }, [reduced]);
  React.useEffect(() => {
    if (disabled) cancelRef.current();
  }, [disabled]);
  return { status, progress, begin, cancel };
}
