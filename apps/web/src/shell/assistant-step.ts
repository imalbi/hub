import { m } from '../paraglide/messages.js';
import type { AssistantAnswer } from './chat-parts.tsx';

const labels: Record<AssistantAnswer['steps'][number]['status'], () => string> = {
  done: m.assistant_done,
  'awaiting confirmation': m.assistant_confirm,
  refused: m.assistant_refused,
  skipped: m.assistant_skipped,
  failed: m.assistant_failed,
};

export const stepStatusLabel = (step: AssistantAnswer['steps'][number]) => labels[step.status]();
