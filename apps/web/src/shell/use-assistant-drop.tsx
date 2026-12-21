import { animate } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

// Plan 252 slice 6: the assistant panel squeezes out of the dock chip as a drop (prototype variant A).

type Rect = { left: number; top: number; width: number; height: number };
type AssistantPhase = 'closed' | 'opening' | 'open' | 'closing';
type AnimationHandle = { finished: Promise<unknown>; stop: () => void };

type DropMetrics = {
  dropWidth: number;
  dropHeight: number;
  dropGap: number;
  dropStartHeight: number;
  neckInsetX: number;
  neckInsetY: number;
  radiusPx: number;
  blurStdDev: number;
};

type CloseSnapshot = {
  panelVisible: boolean;
  panelRect: Rect | null;
  standinRect: Rect | null;
  dropRect: Rect | null;
};

const DROP_EASE_IN = [0.5, 0, 0.75, 0] as const;

function spring(visualDuration: number, bounce: number) {
  return { type: 'spring' as const, visualDuration, bounce };
}

function readCssLengthPx(value: string, rootFontSize: number): number | null {
  const trimmed = value.trim();
  if (trimmed.endsWith('rem')) return Number.parseFloat(trimmed) * rootFontSize;
  if (trimmed.endsWith('px')) return Number.parseFloat(trimmed);
  return null;
}

function measureDropMetrics(): DropMetrics {
  const rootStyles = getComputedStyle(document.documentElement);
  const rootFontSize = Number.parseFloat(rootStyles.fontSize) || 16;
  const bodyStyles = getComputedStyle(document.body);
  // Prototype stage is 16 px per desk rem (1280 * 1.5 = 1920 at 24 px root).
  const dropWidth = readCssLengthPx(rootStyles.getPropertyValue('--spacing-ball'), rootFontSize) ?? 3.5 * rootFontSize;
  const dropGap = readCssLengthPx(rootStyles.getPropertyValue('--spacing-xs'), rootFontSize) ?? 0.5 * rootFontSize;
  const neckInsetY = readCssLengthPx(rootStyles.getPropertyValue('--spacing-2xs'), rootFontSize) ?? 0.25 * rootFontSize;
  const radiusPx = readCssLengthPx(bodyStyles.getPropertyValue('--radius-xl'), rootFontSize) ?? 2 * rootFontSize;
  return {
    dropWidth,
    dropHeight: dropWidth * 1.5,
    dropGap,
    dropStartHeight: 0.875 * rootFontSize,
    neckInsetX: 0.375 * rootFontSize,
    neckInsetY,
    radiusPx,
    blurStdDev: 7 * (rootFontSize / 16),
  };
}

function rectFromEl(el: Element): Rect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function placeEl(el: HTMLElement, rect: Rect, radiusPx?: number) {
  el.style.left = `${rect.left}px`;
  el.style.top = `${rect.top}px`;
  el.style.width = `${rect.width}px`;
  el.style.height = `${rect.height}px`;
  if (radiusPx !== undefined) el.style.borderRadius = `${radiusPx}px`;
}

function isReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function clearControls(anims: AnimationHandle[], timers: number[]) {
  for (const anim of anims) anim.stop();
  anims.length = 0;
  for (const id of timers) window.clearTimeout(id);
  timers.length = 0;
}

function isShown(el: HTMLElement | null): el is HTMLElement {
  return el !== null && el.style.display !== '' && el.style.display !== 'none';
}

/** Drives the desk assistant panel open and close: phase state, the chip and panel refs, and the goo/stand-in overlay layer the drop draws in. */
export function useAssistantDrop(narrow: boolean) {
  const [assistantPhase, setAssistantPhase] = useState<AssistantPhase>('closed');
  const [assistantSettled, setAssistantSettled] = useState(false);
  const [assistantContentReady, setAssistantContentReady] = useState(false);
  const assistantChipRef = useRef<HTMLButtonElement>(null);
  const assistantPanelRef = useRef<HTMLElement>(null);
  const gooLayerRef = useRef<HTMLDivElement>(null);
  const gooBlurRef = useRef<SVGFEGaussianBlurElement>(null);
  const neckRef = useRef<HTMLDivElement>(null);
  const dropRef = useRef<HTMLDivElement>(null);
  const standinRef = useRef<HTMLDivElement>(null);
  const runIdRef = useRef(0);
  const animsRef = useRef<AnimationHandle[]>([]);
  const timersRef = useRef<number[]>([]);
  const closeSnapshotRef = useRef<CloseSnapshot | null>(null);
  const assistantOpen = assistantPhase === 'opening' || assistantPhase === 'open';

  function openAssistant() {
    if (assistantPhase === 'opening' || assistantPhase === 'open') return;
    closeSnapshotRef.current = null;
    setAssistantSettled(false);
    setAssistantContentReady(false);
    setAssistantPhase('opening');
  }

  function closeAssistant() {
    if (assistantPhase === 'closed' || assistantPhase === 'closing') return;
    const panel = assistantPanelRef.current;
    const standin = standinRef.current;
    const goo = gooLayerRef.current;
    const drop = dropRef.current;
    const panelVisible =
      panel !== null &&
      panel.style.visibility !== 'hidden' &&
      Number.parseFloat(getComputedStyle(panel).opacity) > 0.01;
    closeSnapshotRef.current = {
      panelVisible,
      panelRect: panel ? rectFromEl(panel) : null,
      standinRect: isShown(standin) ? rectFromEl(standin) : null,
      dropRect: isShown(goo) && drop ? rectFromEl(drop) : null,
    };
    setAssistantSettled(false);
    setAssistantPhase('closing');
  }

  function toggleAssistant() {
    if (assistantOpen) closeAssistant();
    else openAssistant();
  }

  useLayoutEffect(() => {
    if (narrow || assistantPhase !== 'opening') return;
    const panel = assistantPanelRef.current;
    if (!panel) return;
    panel.style.visibility = 'hidden';
    panel.style.opacity = '0';
  }, [assistantPhase, narrow]);

  useEffect(() => {
    if (narrow) {
      runIdRef.current += 1;
      clearControls(animsRef.current, timersRef.current);
      if (gooLayerRef.current) gooLayerRef.current.style.display = 'none';
      if (standinRef.current) standinRef.current.style.display = 'none';
      if (assistantChipRef.current) assistantChipRef.current.style.transform = '';
      return;
    }
    if (assistantPhase !== 'opening' && assistantPhase !== 'closing') return;

    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    const anims = animsRef.current;
    const timers = timersRef.current;
    clearControls(anims, timers);
    const chip = assistantChipRef.current;
    const panel = assistantPanelRef.current;
    const goo = gooLayerRef.current;
    const neck = neckRef.current;
    const drop = dropRef.current;
    const standin = standinRef.current;

    const track = (anim: AnimationHandle): AnimationHandle => {
      anims.push(anim);
      return anim;
    };
    const waitMs = (ms: number): Promise<boolean> =>
      new Promise((resolve) => {
        const timerId = window.setTimeout(() => {
          resolve(runIdRef.current === runId);
        }, ms);
        timers.push(timerId);
      });
    const resetChip = () => {
      if (chip) chip.style.transform = '';
    };
    const hideOverlays = () => {
      if (goo) goo.style.display = 'none';
      if (standin) standin.style.display = 'none';
    };

    async function runOpen() {
      if (!panel) return;
      hideOverlays();
      const chipRect = chip ? rectFromEl(chip) : null;
      if (
        isReducedMotion() ||
        !chip ||
        !chipRect ||
        chipRect.width <= 0 ||
        chipRect.height <= 0 ||
        !goo ||
        !neck ||
        !drop ||
        !standin
      ) {
        setAssistantContentReady(true);
        panel.style.visibility = 'visible';
        await track(animate(panel, { opacity: [0, 1] }, { duration: 0.15, ease: 'easeOut' })).finished;
        if (runIdRef.current !== runId) return;
        setAssistantSettled(true);
        setAssistantPhase('open');
        return;
      }

      const panelRect = rectFromEl(panel);
      const metrics = measureDropMetrics();
      const cx = chipRect.left + chipRect.width / 2;
      gooBlurRef.current?.setAttribute('stdDeviation', String(metrics.blurStdDev));
      placeEl(
        neck,
        {
          left: chipRect.left + metrics.neckInsetX,
          top: chipRect.top + metrics.neckInsetY,
          width: chipRect.width - 2 * metrics.neckInsetX,
          height: chipRect.height - 2 * metrics.neckInsetY,
        },
        chipRect.height / 2,
      );
      placeEl(
        drop,
        {
          left: cx - chipRect.width * 0.3,
          top: chipRect.top + metrics.neckInsetY,
          width: chipRect.width * 0.6,
          height: metrics.dropStartHeight,
        },
        metrics.dropStartHeight / 2,
      );
      goo.style.display = 'block';
      track(animate(chip, { scaleX: [1, 1.05, 1], scaleY: [1, 0.9, 1] }, { duration: 0.24, ease: 'easeOut' }));
      const squeeze = [
        track(
          animate(
            drop,
            { top: chipRect.top - metrics.dropHeight - metrics.dropGap, height: metrics.dropHeight },
            spring(0.22, 0.35),
          ),
        ),
        track(
          animate(
            drop,
            {
              left: cx - metrics.dropWidth / 2,
              width: metrics.dropWidth,
              borderRadius: `${metrics.dropWidth / 2}px`,
            },
            spring(0.18, 0.3),
          ),
        ),
      ];
      // Hand off on time, not on rest: a bouncy spring settles long after it looks done.
      if (!(await waitMs(210))) return;
      for (const anim of squeeze) anim.stop();
      const dropRect = rectFromEl(drop);
      goo.style.display = 'none';
      placeEl(standin, dropRect, metrics.dropWidth / 2);
      standin.style.display = 'block';
      standin.style.opacity = '1';
      const flight = Promise.all([
        track(animate(standin, { top: panelRect.top }, spring(0.34, 0.12))).finished,
        track(animate(standin, { height: panelRect.height }, spring(0.36, 0.16))).finished,
        track(animate(standin, { left: panelRect.left }, spring(0.42, 0.1))).finished,
        track(animate(standin, { width: panelRect.width }, spring(0.44, 0.24))).finished,
        track(animate(standin, { borderRadius: `${metrics.radiusPx}px` }, { duration: 0.3, ease: 'easeOut' })).finished,
      ]);
      if (!(await waitMs(320))) return;
      setAssistantContentReady(true);
      panel.style.visibility = 'visible';
      await track(animate(panel, { opacity: [0, 1] }, { duration: 0.16, ease: 'easeOut' })).finished;
      if (runIdRef.current !== runId) return;
      await flight;
      if (runIdRef.current !== runId) return;
      standin.style.display = 'none';
      resetChip();
      setAssistantSettled(true);
      setAssistantPhase('open');
    }

    async function runClose() {
      const snapshot = closeSnapshotRef.current;
      closeSnapshotRef.current = null;
      const chipRect = chip ? rectFromEl(chip) : null;
      if (
        !panel ||
        isReducedMotion() ||
        !chip ||
        !chipRect ||
        chipRect.width <= 0 ||
        chipRect.height <= 0 ||
        !goo ||
        !neck ||
        !drop ||
        !standin
      ) {
        hideOverlays();
        resetChip();
        if (panel && snapshot?.panelVisible !== false) {
          await track(animate(panel, { opacity: 0 }, { duration: 0.12, ease: 'easeIn' })).finished;
          if (runIdRef.current !== runId) return;
          panel.style.visibility = 'hidden';
        }
        setAssistantContentReady(false);
        setAssistantSettled(false);
        setAssistantPhase('closed');
        chip?.focus({ preventScroll: true });
        return;
      }

      const metrics = measureDropMetrics();
      const cx = chipRect.left + chipRect.width / 2;
      gooBlurRef.current?.setAttribute('stdDeviation', String(metrics.blurStdDev));
      const dropTarget: Rect = {
        left: cx - metrics.dropWidth / 2,
        top: chipRect.top - metrics.dropHeight - metrics.dropGap,
        width: metrics.dropWidth,
        height: metrics.dropHeight,
      };
      const neckRect: Rect = {
        left: chipRect.left + metrics.neckInsetX,
        top: chipRect.top + metrics.neckInsetY,
        width: chipRect.width - 2 * metrics.neckInsetX,
        height: chipRect.height - 2 * metrics.neckInsetY,
      };
      const sinkTarget: Rect = {
        left: cx - chipRect.width * 0.3,
        top: chipRect.top + metrics.neckInsetY,
        width: chipRect.width * 0.6,
        height: metrics.dropStartHeight,
      };

      const startFromPanel = snapshot?.panelVisible && snapshot.panelRect;
      const startFromStandin = !startFromPanel && snapshot?.standinRect;
      const startFromDrop = !startFromPanel && !startFromStandin && snapshot?.dropRect;

      if (startFromPanel) {
        goo.style.display = 'none';
        placeEl(standin, startFromPanel, metrics.radiusPx);
        standin.style.display = 'block';
        standin.style.opacity = '1';
        await track(animate(panel, { opacity: 0 }, { duration: 0.09, ease: 'easeIn' })).finished;
        if (runIdRef.current !== runId) return;
        panel.style.visibility = 'hidden';
      } else if (startFromStandin) {
        goo.style.display = 'none';
        placeEl(standin, startFromStandin);
        standin.style.display = 'block';
        standin.style.opacity = '1';
        panel.style.visibility = 'hidden';
      } else if (startFromDrop) {
        standin.style.display = 'none';
        panel.style.visibility = 'hidden';
        placeEl(neck, neckRect, chipRect.height / 2);
        placeEl(drop, startFromDrop, metrics.dropWidth / 2);
        goo.style.display = 'block';
      } else {
        hideOverlays();
        resetChip();
        setAssistantContentReady(false);
        setAssistantSettled(false);
        setAssistantPhase('closed');
        chip.focus({ preventScroll: true });
        return;
      }

      if (startFromPanel || startFromStandin) {
        await Promise.all([
          track(
            animate(
              standin,
              { left: dropTarget.left, width: dropTarget.width },
              { duration: 0.28, ease: DROP_EASE_IN },
            ),
          ).finished,
          track(
            animate(standin, { top: dropTarget.top, height: dropTarget.height }, { duration: 0.3, ease: DROP_EASE_IN }),
          ).finished,
          track(animate(standin, { borderRadius: `${metrics.dropWidth / 2}px` }, { duration: 0.22, ease: 'easeIn' }))
            .finished,
        ]);
        if (runIdRef.current !== runId) return;
        standin.style.display = 'none';
        placeEl(neck, neckRect, chipRect.height / 2);
        placeEl(drop, dropTarget, metrics.dropWidth / 2);
        goo.style.display = 'block';
      }

      await track(
        animate(
          drop,
          {
            top: sinkTarget.top,
            height: sinkTarget.height,
            width: sinkTarget.width,
            left: sinkTarget.left,
            borderRadius: `${metrics.dropStartHeight / 2}px`,
          },
          { duration: 0.13, ease: 'easeIn' },
        ),
      ).finished;
      if (runIdRef.current !== runId) return;
      goo.style.display = 'none';
      animate(chip, { scaleX: [1.08, 1], scaleY: [0.88, 1] }, spring(0.28, 0.5));
      setAssistantContentReady(false);
      setAssistantSettled(false);
      setAssistantPhase('closed');
      chip.focus({ preventScroll: true });
    }

    if (assistantPhase === 'opening') {
      void runOpen();
    } else {
      void runClose();
    }

    return () => {
      if (runIdRef.current === runId) {
        runIdRef.current += 1;
        clearControls(anims, timers);
      }
    };
  }, [assistantPhase, narrow]);

  const layer = (
    <>
      <svg width="0" height="0" className="pointer-events-none fixed" aria-hidden="true">
        <defs>
          <filter id="assistant-goo" x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur ref={gooBlurRef} in="SourceGraphic" stdDeviation="7" result="b" />
            <feColorMatrix in="b" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 24 -10" result="g" />
            <feComposite in="SourceGraphic" in2="g" operator="atop" />
          </filter>
        </defs>
      </svg>
      <div ref={gooLayerRef} data-assistant-goo aria-hidden="true" className="desk-assistant-goo">
        <div ref={neckRef} data-assistant-neck className="desk-assistant-goo-part" />
        <div ref={dropRef} data-assistant-drop className="desk-assistant-goo-part" />
      </div>
      <div ref={standinRef} data-assistant-standin aria-hidden="true" className="desk-assistant-standin" />
    </>
  );

  return {
    phase: assistantPhase,
    open: assistantOpen,
    settled: assistantSettled,
    contentReady: assistantContentReady,
    chipRef: assistantChipRef,
    panelRef: assistantPanelRef,
    layer,
    openAssistant,
    closeAssistant,
    toggleAssistant,
  };
}
