import type { ThinkingStatus, ThinkingStepStatus } from '../components/ui/thinking-trace.tsx';

export type RawStepStatus = 'done' | 'awaiting confirmation' | 'refused' | 'failed' | 'skipped';

export interface RawTurnStep {
  path: string;
  label?: string;
  rawStatus: RawStepStatus;
  output?: string;
}

export interface TraceSummarySegment {
  moduleName: string;
  text: string;
  failed: boolean;
}

export interface MappedTraceStep {
  label: string;
  status: ThinkingStepStatus;
  output?: string;
}

export interface TurnTraceModel {
  status: Exclude<ThinkingStatus, 'running' | 'cancelled'>;
  hasFailure: boolean;
  summaryLabel: string;
  summarySegments: TraceSummarySegment[];
  steps: MappedTraceStep[];
}

export function actionModuleName(path: string): string {
  const dot = path.indexOf('.');
  return dot === -1 ? path : path.slice(0, dot);
}

function mapStepStatus(status: RawStepStatus): ThinkingStepStatus {
  if (status === 'done') return 'done';
  if (status === 'failed' || status === 'refused') return 'error';
  return 'pending';
}

export function buildTurnTrace({
  steps,
  resolveModuleName,
  formatModuleFailed,
}: {
  steps: readonly RawTurnStep[];
  resolveModuleName: (moduleKey: string) => string;
  formatModuleFailed: (moduleName: string) => string;
}): TurnTraceModel {
  const segmentsByKey = new Map<string, { moduleName: string; failed: boolean }>();
  const orderedEntries: { moduleName: string; failed: boolean }[] = [];
  let hasFailure = false;

  const mappedSteps: MappedTraceStep[] = steps.map((step) => {
    const moduleKey = actionModuleName(step.path);
    const moduleName = resolveModuleName(moduleKey);
    const failed = step.rawStatus === 'failed' || step.rawStatus === 'refused';
    if (failed) hasFailure = true;

    const existing = segmentsByKey.get(moduleKey);
    if (existing) {
      if (failed) existing.failed = true;
    } else {
      const entry = { moduleName, failed };
      segmentsByKey.set(moduleKey, entry);
      orderedEntries.push(entry);
    }

    // Never expose raw machine paths (e.g. `calendar.range` for pageOnly actions after reload).
    const cleanLabel = step.label && step.label !== step.path ? step.label : moduleName;
    return {
      label: cleanLabel,
      status: mapStepStatus(step.rawStatus),
      output: step.output,
    };
  });

  const summarySegments: TraceSummarySegment[] = orderedEntries.map((entry) => ({
    moduleName: entry.moduleName,
    text: entry.failed ? formatModuleFailed(entry.moduleName) : entry.moduleName,
    failed: entry.failed,
  }));

  return {
    status: hasFailure ? 'error' : 'done',
    hasFailure,
    summaryLabel: summarySegments.map((segment) => segment.text).join(', '),
    summarySegments,
    steps: mappedSteps,
  };
}
