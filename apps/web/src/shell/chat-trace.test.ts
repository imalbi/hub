import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { actionModuleName, buildTurnTrace } from './chat-trace.ts';

const moduleNames: Record<string, string> = {
  calendar: 'Calendario',
  notes: 'Post-it',
  audio: 'Audio',
  studio: 'Studio',
};

function resolveModuleName(key: string): string {
  return moduleNames[key] ?? key;
}

function formatModuleFailed(moduleName: string): string {
  return `${moduleName} non riuscito`;
}

void describe('actionModuleName', async () => {
  await it('extracts module prefix before the first dot', () => {
    assert.equal(actionModuleName('calendar.range'), 'calendar');
    assert.equal(actionModuleName('audio.setOutput'), 'audio');
    assert.equal(actionModuleName('standalone'), 'standalone');
  });
});

void describe('buildTurnTrace', async () => {
  await it('builds folded module summary in first-appearance order without machine paths', () => {
    const trace = buildTurnTrace({
      steps: [
        { path: 'calendar.range', label: 'Calendario di domani', rawStatus: 'done', output: '{"events":[]}' },
        { path: 'notes.open', label: 'Apri Post-it', rawStatus: 'done', output: '{"notes":["Spesa"]}' },
      ],
      resolveModuleName,
      formatModuleFailed,
    });

    assert.equal(trace.status, 'done');
    assert.equal(trace.hasFailure, false);
    assert.equal(trace.summaryLabel, 'Calendario, Post-it');
    assert.deepEqual(trace.summarySegments, [
      { moduleName: 'Calendario', text: 'Calendario', failed: false },
      { moduleName: 'Post-it', text: 'Post-it', failed: false },
    ]);
    assert.deepEqual(trace.steps, [
      { label: 'Calendario di domani', status: 'done', output: '{"events":[]}' },
      { label: 'Apri Post-it', status: 'done', output: '{"notes":["Spesa"]}' },
    ]);
  });

  await it('deduplicates repeated modules in order of first appearance', () => {
    const trace = buildTurnTrace({
      steps: [
        { path: 'audio.setOutput', label: 'Seleziona uscita audio', rawStatus: 'done' },
        { path: 'audio.setVolume', label: 'Imposta volume', rawStatus: 'done' },
      ],
      resolveModuleName,
      formatModuleFailed,
    });

    assert.equal(trace.summaryLabel, 'Audio');
    assert.equal(trace.steps.length, 2);
  });

  await it('marks error status and highlights only failed modules in mixed turns', () => {
    const trace = buildTurnTrace({
      steps: [
        { path: 'calendar.range', label: 'Calendario di domani', rawStatus: 'done' },
        { path: 'studio.plan', label: 'Leggi piano di studio', rawStatus: 'failed', output: 'Errore rete' },
      ],
      resolveModuleName,
      formatModuleFailed,
    });

    assert.equal(trace.status, 'error');
    assert.equal(trace.hasFailure, true);
    assert.equal(trace.summaryLabel, 'Calendario, Studio non riuscito');
    assert.deepEqual(trace.summarySegments, [
      { moduleName: 'Calendario', text: 'Calendario', failed: false },
      { moduleName: 'Studio', text: 'Studio non riuscito', failed: true },
    ]);
    assert.equal(trace.steps[1]?.status, 'error');
  });

  await it('handles a single failed step', () => {
    const trace = buildTurnTrace({
      steps: [{ path: 'studio.plan', label: 'Leggi piano di studio', rawStatus: 'failed' }],
      resolveModuleName,
      formatModuleFailed,
    });

    assert.equal(trace.status, 'error');
    assert.equal(trace.summaryLabel, 'Studio non riuscito');
    assert.deepEqual(trace.summarySegments, [{ moduleName: 'Studio', text: 'Studio non riuscito', failed: true }]);
  });

  await it('falls back to module label instead of raw machine path when registry label is absent', () => {
    const trace = buildTurnTrace({
      steps: [
        { path: 'calendar.range', rawStatus: 'done' },
        { path: 'notes.open', label: 'notes.open', rawStatus: 'done' },
      ],
      resolveModuleName,
      formatModuleFailed,
    });

    assert.equal(trace.summaryLabel, 'Calendario, Post-it');
    assert.deepEqual(
      trace.steps.map((step) => step.label),
      ['Calendario', 'Post-it'],
    );
  });
});
