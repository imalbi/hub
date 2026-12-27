import { globSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

export type TokenViolation = {
  file: string;
  line: number;
  rule: 'arbitrary-value' | 'font-mono' | 'numeric-width' | 'raw-button' | 'raw-field' | 'uppercase';
  text: string;
};

const ARBITRARY_UTILITY = /(^|[" :])(-?[a-z]+(-[a-z]+)*)-\[/u;
// The spacing scale is reset: numeric widths other than zero have no generated CSS.
const NUMERIC_WIDTH = /(?:^|[\s"'`:])(w-\d+(?:\.\d+)?)(?=$|[\s"'`}])/gu;
const FONT_MONO = /\bfont-mono\b/u;
const UPPERCASE_TOKEN = /(?:^|[\s:])uppercase(?=\s|$)/u;

// The word is also plain English: it counts only inside a quoted run that reads as a class list.
function handWrittenCaps(line: string): boolean {
  return line
    .split(/["'`{}]/u)
    .some(
      (part) =>
        UPPERCASE_TOKEN.test(part) &&
        !/[<>]/u.test(part) &&
        (/^\s*(?:\S+:)?uppercase\s*$/u.test(part) || part.includes('-') || line.includes('className="')),
    );
}

const NOT_TEXT = /\btype=(?:"|\{')(?:radio|checkbox|range|file|hidden)\b/u;
const FIELD_HELP: Record<string, string> = {
  input: 'use Input, SearchInput or StepperInput from components/ui',
  textarea: 'use Textarea from components/ui',
  select: 'use Select or PillSelect from components/ui',
};

/** Up to the `>` that closes the opening tag: an arrow function in a prop has one too, inside braces. */
function openingTag(source: string, start: number): string {
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') depth -= 1;
    else if (source[i] === '>' && depth === 0) return source.slice(start, i);
  }
  return source.slice(start);
}

/** Text fields drawn by hand: each page ended up with its own look. `raw-field: <reason>` above or inside allows one. */
function rawFields(source: string): { line: number; text: string }[] {
  const lines = source.split('\n');
  return [...source.matchAll(/<(input|textarea|select)(?=[\s/>])/gu)].flatMap((match) => {
    const name = match[1] ?? '';
    const tag = openingTag(source, match.index);
    const line = source.slice(0, match.index).split('\n').length;
    if (/^\s*(?:\/\/|\*|\/\*)/u.test(lines[line - 1] ?? '')) return [];
    if (name === 'input' && NOT_TEXT.test(tag)) return [];
    if (/raw-field: \S/u.test(`${lines[line - 2] ?? ''}\n${tag}`)) return [];
    return [{ line, text: `<${name}>: ${FIELD_HELP[name] ?? ''}, or say why with "raw-field: <reason>"` }];
  });
}

/**
 * Pills drawn by hand. Only the button's own tag is read: a class built in a const or a helper is not seen.
 * `raw-button: <reason>` above or inside allows one.
 */
function rawButtons(source: string): number[] {
  const lines = source.split('\n');
  return [...source.matchAll(/<button(?=[\s/>])/gu)].flatMap((match) => {
    const tag = openingTag(source, match.index);
    const line = source.slice(0, match.index).split('\n').length;
    if (!tag.includes('rounded-full') || /^\s*(?:\/\/|\*|\/\*)/u.test(lines[line - 1] ?? '')) return [];
    return /raw-button: \S/u.test(`${lines[line - 2] ?? ''}\n${tag}`) ? [] : [line];
  });
}

export function lintTokens(rootDir: string): TokenViolation[] {
  const base = resolve(rootDir);
  const files = globSync('**/*.tsx', { cwd: base }).toSorted();
  const violations: TokenViolation[] = [];

  for (const rawRel of files) {
    const posix = rawRel.replaceAll('\\', '/');
    if (
      posix.split('/').includes('node_modules') ||
      /(?:^|\/)paraglide\//.test(posix) ||
      /(?:^|\/)components\/ui\//.test(posix)
    )
      continue;
    const full = resolve(base, rawRel);
    const source = readFileSync(full, 'utf8');
    const lines = source.split(/\r?\n/);
    for (const field of rawFields(source))
      violations.push({
        file: relative(process.cwd(), full).replaceAll('\\', '/') || posix,
        line: field.line,
        rule: 'raw-field',
        text: field.text,
      });
    for (const line of rawButtons(source))
      violations.push({
        file: relative(process.cwd(), full).replaceAll('\\', '/') || posix,
        line,
        rule: 'raw-button',
        text: '<button> pill: use Button or IconButton from components/ui, or say why with "raw-button: <reason>"',
      });
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(NUMERIC_WIDTH)) {
        if (match[1] === 'w-0') continue;
        violations.push({
          file: relative(process.cwd(), full).replaceAll('\\', '/') || posix,
          line: index + 1,
          rule: 'numeric-width',
          text: match[1] ?? '',
        });
      }
      const arb = ARBITRARY_UTILITY.exec(line);
      if (arb) {
        violations.push({
          file: relative(process.cwd(), full).replaceAll('\\', '/') || posix,
          line: index + 1,
          rule: 'arbitrary-value',
          text: arb[0].trim(),
        });
      }
      if (FONT_MONO.test(line)) {
        violations.push({
          file: relative(process.cwd(), full).replaceAll('\\', '/') || posix,
          line: index + 1,
          rule: 'font-mono',
          text: 'font-mono',
        });
      }
      if (handWrittenCaps(line)) {
        violations.push({
          file: relative(process.cwd(), full).replaceAll('\\', '/') || posix,
          line: index + 1,
          rule: 'uppercase',
          text: 'uppercase: use text-caps',
        });
      }
    }
  }
  return violations;
}

if (import.meta.main) {
  const target = process.argv[2] ?? 'src';
  const violations = lintTokens(target);
  for (const v of violations) {
    process.stderr.write(`${v.file}:${v.line}: ${v.rule} (${v.text})\n`);
  }
  process.exitCode = violations.length === 0 ? 0 : 1;
}
