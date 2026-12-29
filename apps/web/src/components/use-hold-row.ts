import * as React from 'react';

export const HOLD_LIGHT_MS = 120;
export const HOLD_OPEN_MS = 500;
export const HOLD_MOVE_PX = 7;
// Same guard width as useSwipeRow so iOS edge-back gestures stay untouched.
const EDGE_GUARD_PX = 24;
const CLICK_SUPPRESS_MS = 350;

export function holdMoved(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= HOLD_MOVE_PX;
}

export function isLeftEdge(clientX: number): boolean {
  return clientX < EDGE_GUARD_PX;
}

export function useHoldRow({ disabled = false, onOpen }: { disabled?: boolean; onOpen: () => void }) {
  const rootRef = React.useRef<HTMLDivElement>(null);
  const [down, setDown] = React.useState(false);
  const onOpenRef = React.useRef(onOpen);
  const disabledRef = React.useRef(disabled);
  React.useLayoutEffect(() => {
    onOpenRef.current = onOpen;
    disabledRef.current = disabled;
  });

  React.useEffect(() => {
    const el = rootRef.current;
    if (!el) return;

    let pointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let holdFired = false;
    let suppressClick = false;
    let lightTimer: ReturnType<typeof setTimeout> | null = null;
    let openTimer: ReturnType<typeof setTimeout> | null = null;
    let clickTimer: ReturnType<typeof setTimeout> | null = null;

    const clearHoldTimers = () => {
      if (lightTimer !== null) {
        clearTimeout(lightTimer);
        lightTimer = null;
      }
      if (openTimer !== null) {
        clearTimeout(openTimer);
        openTimer = null;
      }
    };

    const clearClickTimer = () => {
      if (clickTimer !== null) {
        clearTimeout(clickTimer);
        clickTimer = null;
      }
    };

    const cancel = () => {
      clearHoldTimers();
      pointerId = null;
      setDown(false);
    };

    const removeWindowListeners = () => {
      window.removeEventListener('pointermove', onWindowMove);
      window.removeEventListener('pointerup', onWindowUp);
      window.removeEventListener('pointercancel', onWindowCancel);
    };

    const onWindowMove = (event: PointerEvent) => {
      if (pointerId === null || event.pointerId !== pointerId) return;
      if (holdFired) return;
      if (el.querySelector('[data-moving]') || holdMoved(event.clientX - startX, event.clientY - startY)) {
        cancel();
        removeWindowListeners();
      }
    };

    const onWindowUp = (event: PointerEvent) => {
      if (pointerId === null || event.pointerId !== pointerId) return;
      clearHoldTimers();
      pointerId = null;
      setDown(false);
      removeWindowListeners();
      if (holdFired) {
        holdFired = false;
        clearClickTimer();
        clickTimer = setTimeout(() => {
          suppressClick = false;
          clickTimer = null;
        }, CLICK_SUPPRESS_MS);
      }
    };

    const onWindowCancel = (event: PointerEvent) => {
      if (pointerId === null || event.pointerId !== pointerId) return;
      holdFired = false;
      suppressClick = false;
      clearClickTimer();
      cancel();
      removeWindowListeners();
    };

    const onPointerDown = (event: PointerEvent) => {
      suppressClick = false;
      holdFired = false;
      clearClickTimer();
      if (disabledRef.current || event.button !== 0 || !event.isPrimary) return;
      if (isLeftEdge(event.clientX)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('button[data-hold-trigger], dialog')) return;
      if (el.querySelector('[data-open="true"]')) return;

      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      lightTimer = setTimeout(() => {
        lightTimer = null;
        if (pointerId === null || el.querySelector('[data-moving]')) {
          cancel();
          removeWindowListeners();
          return;
        }
        setDown(true);
      }, HOLD_LIGHT_MS);
      openTimer = setTimeout(() => {
        openTimer = null;
        if (pointerId === null || el.querySelector('[data-moving]')) {
          cancel();
          removeWindowListeners();
          return;
        }
        holdFired = true;
        suppressClick = true;
        setDown(false);
        onOpenRef.current();
      }, HOLD_OPEN_MS);
      window.addEventListener('pointermove', onWindowMove);
      window.addEventListener('pointerup', onWindowUp);
      window.addEventListener('pointercancel', onWindowCancel);
    };

    // Capture phase stops post-hold finger drift before useSwipeRow sees it; pointerup still bubbles so swipe clears its drag.
    const onMoveCapture = (event: PointerEvent) => {
      if (holdFired && pointerId !== null && event.pointerId === pointerId) {
        event.stopPropagation();
      }
    };

    const onClickCapture = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('dialog')) return;
      if (!suppressClick) return;
      event.preventDefault();
      event.stopPropagation();
      suppressClick = false;
      clearClickTimer();
    };

    const onContextMenu = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('dialog')) return;
      event.preventDefault();
    };

    el.addEventListener('pointerdown', onPointerDown);
    el.addEventListener('pointermove', onMoveCapture, true);
    el.addEventListener('click', onClickCapture, true);
    el.addEventListener('contextmenu', onContextMenu);
    return () => {
      clearHoldTimers();
      clearClickTimer();
      removeWindowListeners();
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('pointermove', onMoveCapture, true);
      el.removeEventListener('click', onClickCapture, true);
      el.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  return { rootRef, down };
}
