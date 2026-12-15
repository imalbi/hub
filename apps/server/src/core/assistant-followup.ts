export const FOLLOW_UP_MAX_CHARS = 60;

const SEGUITO_LINE_RE = /^[ \t]*SEGUITO\s*:/i;
const SEGUITO_PREFIX_RE = /^seguito[ \t]*$/i;
const MARKUP_RE = /[<>`*_#[\]]/u;
const URL_RE = /https?:\/\//i;
// Qwen on llama.cpp writes its own tool-call markup as text when the request offers no tools (the answer after a read,
// plan 216): one tag per line, and these lines never reach the owner.
const TOOL_MARKUP_LINE_RE = /^[ \t]*<\/?(?:tool_call|function(?:=[\w.-]+)?|parameter(?:=[\w.-]+)?)>[ \t]*$/;
const TOOL_MARKUP_PREFIX_RE = /^<\/?[\w=.-]*>?$/;

/** Removes whole lines of tool-call markup (`<tool_call>`, `<function=hub_answer>`, `<parameter=text>` and closers). */
export function stripToolMarkup(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => !TOOL_MARKUP_LINE_RE.test(line))
    .join('\n');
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

/**
 * Extracts and validates an optional trailing `SEGUITO: ...` ready reply from a model answer.
 * Strips the `SEGUITO:` line (and anything after it) from `text`; invalid or overlong replies are dropped silently.
 */
export function extractFollowUp(answer: string): { text: string; followUp?: string } {
  const raw = stripToolMarkup(answer);
  const lines = raw.trimEnd().split(/\r?\n/);
  const idx = lines.findLastIndex((line) => SEGUITO_LINE_RE.test(line));
  if (idx === -1) return { text: raw };

  const shown = lines.slice(0, idx).join('\n').trimEnd();
  const hasExtraLines = lines.slice(idx + 1).some((line) => line.trim().length > 0);
  if (!shown || hasExtraLines) return { text: shown };

  const line = lines[idx] ?? '';
  const colon = line.indexOf(':');
  const candidate = colon === -1 ? '' : line.slice(colon + 1).trim();
  if (!isValidFollowUp(candidate)) return { text: shown };
  return { text: shown, followUp: candidate };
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

      if (SEGUITO_LINE_RE.test(trimmed)) {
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
        if ('seguito'.startsWith(lower) || SEGUITO_PREFIX_RE.test(trimmed) || TOOL_MARKUP_PREFIX_RE.test(trimmed))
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
