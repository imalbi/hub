import { globSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

export type TokenViolation = {
  file: string;
  line: number;
  rule: 'arbitrary-value' | 'font-mono' | 'numeric-width' | 'uppercase';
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
    const lines = readFileSync(full, 'utf8').split(/\r?\n/);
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
