import { z } from 'zod';

export const FOLLOW_UP_MAX_CHARS = 60;

const SEGUITO_LINE_RE = /^[ \t]*SEGUITO\s*:/i;
const SEGUITO_PREFIX_RE = /^seguito[ \t]*$/i;
// The local model sometimes writes the whole block as a JSON array on one line (plan 265).
const SEGUITO_ARRAY_RE = /^[ \t]*\[[ \t]*"SEGUITO\s*:/i;
const SEGUITO_ARRAY_PREFIX_RE = /^\[[ \t]*(?:"(?:s(?:e(?:g(?:u(?:i(?:t(?:o[ \t]*)?)?)?)?)?)?)?)?$/i;
const MARKUP_RE = /[<>`*_#[\]]/u;
const URL_RE = /https?:\/\//i;
// Qwen on llama.cpp writes its own tool-call markup as text when the request offers no tools (the answer after a read,
// plan 216): one tag per line, and these lines never reach the owner.
const TOOL_MARKUP_LINE_RE = /^[ \t]*<\/?(?:tool_call|function(?:=[\w.-]+)?|parameter(?:=[\w.-]+)?)>[ \t]*$/;
// An action it wanted to run, written as text where no tool runs: its values mean nothing to the owner.
const OTHER_TOOL_RE = /^[ \t]*<function=(?!hub_answer>)[\w.-]+>[ \t]*$/;
const TOOL_MARKUP_PREFIX_RE = /^<\/?[\w=.-]*>?$/;

/**
 * Removes whole lines of tool-call markup (`<tool_call>`, `<function=hub_answer>`, `<parameter=text>` and closers), and
 * everything from another tool's call on.
 */
export function stripToolMarkup(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const other = lines.findIndex((line) => OTHER_TOOL_RE.test(line));
  return (other === -1 ? lines : lines.slice(0, other)).filter((line) => !TOOL_MARKUP_LINE_RE.test(line)).join('\n');
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isValidFollowUp(candidate: string): boolean {
  if (candidate.length === 0 || candidate.length > FOLLOW_UP_MAX_CHARS) return false;
  if (hasControlChar(candidate)) return false;
  if (MARKUP_RE.test(candidate) || URL_RE.test(candidate)) return false;
  return true;
}

const FOLLOW_UP_MAX_COUNT = 3;

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();

/** An array line becomes one `SEGUITO:` line per item; a broken one stays a bare marker, so it is hidden. */
function arrayToLines(line: string) {
  if (!SEGUITO_ARRAY_RE.test(line)) return [line];
  try {
    return z.array(z.string()).parse(JSON.parse(line));
  } catch {
    return ['SEGUITO:'];
  }
}

/**
 * Splits the trailing block of `SEGUITO: ...` ready replies off a model answer. `followUp` holds up to three of them,
 * one per line; an invalid one, a repeat or an echo of the question is dropped alone, silently.
 */
export function extractFollowUp(answer: string, question = ''): { text: string; followUp?: string } {
  const raw = stripToolMarkup(answer);
  const lines = raw.trimEnd().split(/\r?\n/).flatMap(arrayToLines);
  const idx = lines.findIndex((line) => SEGUITO_LINE_RE.test(line));
  if (idx === -1) return { text: raw };

  const shown = lines.slice(0, idx).join('\n').trimEnd();
  const block = lines.slice(idx).filter((line) => line.trim().length > 0);
  // Anything written after the block means these were not the answer's closing lines.
  if (!shown || !block.every((line) => SEGUITO_LINE_RE.test(line))) return { text: shown };

  const seen = new Set([fold(question)]);
  const kept: string[] = [];
  for (const line of block) {
    const candidate = line.slice(line.indexOf(':') + 1).trim();
    if (!isValidFollowUp(candidate) || seen.has(fold(candidate))) continue;
    seen.add(fold(candidate));
    kept.push(candidate);
  }
  if (kept.length === 0) return { text: shown };
  return { text: shown, followUp: kept.slice(0, FOLLOW_UP_MAX_COUNT).join('\n') };
}

/**
 * Buffers line-start prefixes that could turn into `SEGUITO:` so the hidden marker never flashes during streaming.
 */
export function createFollowUpStreamFilter(onChunk?: (chunk: string) => void) {
  let pending = '';
  let suppressing = false;
  let atLineStart = true;

  function emit(text: string) {
    if (text.length > 0) onChunk?.(text);
  }

  function push(chunk: string) {
    if (suppressing || !onChunk || !chunk) return;
    pending += chunk;

    while (pending.length > 0) {
      if (!atLineStart) {
        const nl = pending.indexOf('\n');
        if (nl === -1) {
          emit(pending);
          pending = '';
          break;
        }
        if (nl > 0) {
          emit(pending.slice(0, nl));
          pending = pending.slice(nl);
        }
        atLineStart = true;
        continue;
      }

      const wsMatch = /^(?:[ \t]*\r?\n)*/.exec(pending);
      const wsPrefix = wsMatch?.[0] ?? '';
      const rest = pending.slice(wsPrefix.length);
      if (rest.length === 0) break;

      const lineEnd = rest.indexOf('\n');
      const currentLine = lineEnd === -1 ? rest : rest.slice(0, lineEnd);
      const trimmed = currentLine.replace(/\r$/, '').replace(/^[ \t]+/, '');

      if (trimmed.length === 0) break;

      if (
        SEGUITO_LINE_RE.test(trimmed) ||
        SEGUITO_ARRAY_RE.test(trimmed) ||
        (lineEnd !== -1 && OTHER_TOOL_RE.test(trimmed))
      ) {
        suppressing = true;
        pending = '';
        break;
      }

      if (lineEnd !== -1 && TOOL_MARKUP_LINE_RE.test(currentLine.replace(/\r$/, ''))) {
        pending = rest.slice(lineEnd + 1);
        continue;
      }

      if (lineEnd === -1) {
        const lower = trimmed.toLowerCase();
        if (
          'seguito'.startsWith(lower) ||
          SEGUITO_PREFIX_RE.test(trimmed) ||
          SEGUITO_ARRAY_PREFIX_RE.test(trimmed) ||
          TOOL_MARKUP_PREFIX_RE.test(trimmed)
        )
          break;
        emit(wsPrefix + currentLine);
        pending = '';
        atLineStart = false;
        break;
      }

      emit(wsPrefix + currentLine);
      pending = rest.slice(lineEnd);
    }
  }

  function flush() {
    if (suppressing || !onChunk || !pending) {
      pending = '';
      return;
    }
    const wsMatch = /^(?:[ \t]*\r?\n)*/.exec(pending);
    const rest = pending.slice(wsMatch?.[0]?.length ?? 0);
    if (rest.trim().length > 0 && !SEGUITO_LINE_RE.test(rest) && !TOOL_MARKUP_LINE_RE.test(rest.trimEnd())) {
      emit(pending);
    }
    pending = '';
  }

  return { push, flush };
}
