import { lazy, Suspense } from 'react';
import type { WidgetSize } from '../../lib/widget-size.ts';

// Lazy: the widget asks which modules are on, and that hook reads the module list that imports this file.
const Widget = lazy(() => import('./widget.tsx').then((module) => ({ default: module.CalendarWidget })));

export function CalendarWidgetSlot({ size }: { size: WidgetSize }) {
  return (
    <Suspense fallback={null}>
      <Widget size={size} />
    </Suspense>
  );
}
