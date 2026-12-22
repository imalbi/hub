import { stat } from 'node:fs/promises';
import type { Run } from './exec.ts';
import { hasToolInPath, type ToolLookup } from './module-tools.ts';

export const DEFAULT_PDF_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_PDF_TIMEOUT_MS = 20_000;

export type PdfTextFailureReason = 'missing-tool' | 'no-text' | 'too-large' | 'unreadable';

export type PdfTextResult = { ok: true; pages: string[] } | { ok: false; reason: PdfTextFailureReason };

export type PdfTextOptions = {
  maxPages?: number;
  maxBytes?: number;
  timeoutMs?: number;
  hasTool?: ToolLookup;
};

/** Extracts UTF-8 text per page via `pdftotext` without throwing on missing tools, oversized files or bad PDFs. */
export async function pdfText(
  file: string,
  run: Run,
  {
    maxPages,
    maxBytes = DEFAULT_PDF_MAX_BYTES,
    timeoutMs = DEFAULT_PDF_TIMEOUT_MS,
    hasTool = hasToolInPath,
  }: PdfTextOptions = {},
): Promise<PdfTextResult> {
  let info;
  try {
    info = await stat(file);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (!info.isFile()) return { ok: false, reason: 'unreadable' };
  if (info.size > maxBytes) return { ok: false, reason: 'too-large' };

  const args = ['-enc', 'UTF-8', ...(maxPages !== undefined ? ['-l', String(maxPages)] : []), file, '-'];
  const result = await run('pdftotext', args, { timeoutMs });
  if (result.code !== 0) {
    // Only probe PATH after a failed run so normal calls avoid extra filesystem checks.
    return { ok: false, reason: hasTool('pdftotext') ? 'unreadable' : 'missing-tool' };
  }

  const rawPages = result.stdout.split('\f');
  // pdftotext ends every page with a form feed, leaving a trailing empty element.
  if (rawPages.length > 0 && rawPages.at(-1) === '') rawPages.pop();
  const pages = rawPages.map((page) => page.trim());
  if (!pages.some((page) => page.length > 0)) return { ok: false, reason: 'no-text' };
  return { ok: true, pages };
}
