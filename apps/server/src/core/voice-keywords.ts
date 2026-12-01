import { join } from 'node:path';

export function wakeModels(root: string) {
  const name = 'epoch-12-avg-2-chunk-16-left-64.int8.onnx';
  return {
    encoder: join(root, `encoder-${name}`),
    decoder: join(root, `decoder-${name}`),
    joiner: join(root, `joiner-${name}`),
    tokens: join(root, 'tokens.txt'),
  };
}

// Preserve upstream BPE tokenization; greedy token splitting changes the model's keyword.
export function selectWakeKeyword(source: string, phrase: string, vocabulary: string) {
  if (source.length > 65536 || vocabulary.length > 1_000_000) throw new Error('Keyword data too large');
  const tokens = new Set(vocabulary.split(/\r?\n/u).map((line) => line.trim().split(/\s+/u)[0]));
  const wanted = phrase.toLocaleUpperCase('en-US').replaceAll(/\s+/gu, '');
  const matches: string[] = [];
  for (const line of source.split(/\r?\n/u)) {
    const [encoded, alias, extra] = line.split('@');
    if (!encoded || !alias || extra !== undefined) continue;
    if (alias.trim().toLocaleUpperCase('en-US').replaceAll(/\s+/gu, '') !== wanted) continue;
    const pieces = encoded.trim().split(/\s+/u);
    if (!pieces.length || pieces.length > 100 || pieces.some((piece) => !tokens.has(piece)))
      throw new Error('Invalid keyword tokens');
    // A fixed alias prevents native diagnostics from repeating the configured phrase.
    matches.push(`${pieces.join(' ')} @wake`);
  }
  if (!matches.length || matches.length > 16) throw new Error('Configured keyword unavailable');
  return matches.join('\n') + '\n';
}
