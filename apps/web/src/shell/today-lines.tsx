import { useCallback, useEffect, useState } from 'react';
import type { ModuleUI, TodayDay, TodayLine, TodayLinesHook } from '../lib/module-ui.ts';

type Reported = Record<string, TodayLine[] | null>;

/** The modules' Oggi lines, for the widget and the phone. Render `probes` once: each one runs a module's hook. */
export function useTodayLines(modules: readonly ModuleUI[], days: readonly TodayDay[]) {
  const hooks = modules.flatMap((module) =>
    [module.todayItems ?? []].flat().map((hook, index) => ({ hook, id: `${module.name}-${index}` })),
  );
  const [reported, setReported] = useState<Reported>({});
  const report = useCallback((id: string, lines: TodayLine[] | null) => {
    setReported((previous) =>
      JSON.stringify(previous[id] ?? null) === JSON.stringify(lines) ? previous : { ...previous, [id]: lines },
    );
  }, []);
  const linesOf = (day: TodayDay) => hooks.flatMap(({ id }) => reported[`${id}:${day}`] ?? []);
  const probes = days.flatMap((day) =>
    hooks.map(({ hook, id }) => (
      <LinesProbe key={`${id}:${day}`} id={`${id}:${day}`} useLines={hook} day={day} report={report} />
    )),
  );
  return { probes, linesOf };
}

function LinesProbe({
  id,
  useLines,
  day,
  report,
}: {
  id: string;
  useLines: TodayLinesHook;
  day: TodayDay;
  report: (id: string, lines: TodayLine[] | null) => void;
}) {
  // `useLines`, not `hook` or `use`: the React Compiler skips a call it does not see as a hook (the hooks inside then
  // ran on some renders only: "Cannot set properties of undefined (setting 'destroy')"), and treats a bare `use` as React's.
  const lines = useLines(day);
  const key = JSON.stringify(lines);
  useEffect(() => {
    report(id, lines);
    // The serialised value is the dependency: a hook may return fresh objects on every render.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [id, key, report]);
  useEffect(() => () => report(id, null), [id, report]);
  return null;
}
