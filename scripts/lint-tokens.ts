import { globSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

export type TokenViolation = {
  file: string;
  line: number;
  rule: 'arbitrary-value' | 'font-mono' | 'numeric-width' | 'raw-button' | 'raw-field' | 'raw-title' | 'uppercase';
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

/** From an opening `{` to the one that closes it. */
function bracedExpression(source: string, start: number): string {
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') depth -= 1;
    if (depth === 0) return source.slice(start, i + 1);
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

const CONSTANT = /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=(?=(?!>)\s*([\s\S]*?);[ \t]*$)/gmu;
const RELATIVE_IMPORT = /\bimport\s*\{([^}]*)\}\s*from\s*'(\.[^']*)'/gu;

/** Names read by a class expression: quoted text, template text and property names do not count. */
function namesIn(expression: string): string[] {
  const code = expression.replace(/'[^'\n]*'|"[^"\n]*"/gu, ' ').replace(/([`}])[^`{}$]*(?=\$\{|`)/gu, '$1 ');
  return code.match(/(?<![\w$.-])[A-Za-z_$][\w$]*/gu) ?? [];
}

const SCALE_CLASS =
  /(?:^|[\s"'`])(?:text-(?:caption|label|body|title|heading|display|hero|caps)|sr-only)(?=$|[\s"'`}])/u;

/**
 * Names in a file whose constant value satisfies `matches`, following relative imports in file order.
 * Regex only, so the limit: string, template or expression constants. Functions, object maps, re-exports,
 * default or namespace imports and path aliases are not followed, and scopes are ignored.
 */
function collectNames(
  file: string,
  source: string,
  seen: Map<string, Set<string>>,
  matches: (value: string, names: Set<string>) => boolean,
): Set<string> {
  const known = seen.get(file);
  if (known) return known;
  const names = new Set<string>();
  seen.set(file, names);
  for (const [, list = '', path = ''] of source.matchAll(RELATIVE_IMPORT)) {
    const target = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
      .map((end) => resolve(dirname(file), path + end))
      .find((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile());
    if (!target) continue;
    const imported = collectNames(target, readFileSync(target, 'utf8'), seen, matches);
    for (const item of list.split(',')) {
      const [from = '', to = from] = item.trim().split(/\s+as\s+/u);
      if (imported.has(from)) names.add(to);
    }
  }
  // In file order: a constant built from another one comes after it.
  for (const [, name = '', value = ''] of source.matchAll(CONSTANT)) {
    if (/^\s*[({[<]|=>/u.test(value)) continue;
    if (matches(value, names)) names.add(name);
  }
  return names;
}

function pillNames(file: string, source: string, seen: Map<string, Set<string>>): Set<string> {
  return collectNames(
    file,
    source,
    seen,
    (value, names) => value.includes('rounded-full') || namesIn(value).some((used) => names.has(used)),
  );
}

function scaleNames(file: string, source: string, seen: Map<string, Set<string>>): Set<string> {
  return collectNames(
    file,
    source,
    seen,
    (value, names) => SCALE_CLASS.test(value) || namesIn(value).some((used) => names.has(used)),
  );
}

/**
 * Headings h1 to h3 need a type-scale class or sr-only. `raw-title: <reason>` above or inside allows one.
 * The limit: one branch of a condition with a scale class is enough.
 */
function rawTitles(source: string, scales: Set<string>): { line: number; text: string }[] {
  const lines = source.split('\n');
  return [...source.matchAll(/<(h[1-3])(?=[\s/>])/gu)].flatMap((match) => {
    const tag = openingTag(source, match.index);
    const line = source.slice(0, match.index).split('\n').length;
    if (/^\s*(?:\/\/|\*|\/\*)/u.test(lines[line - 1] ?? '')) return [];
    if (/raw-title: \S/u.test(`${lines[line - 2] ?? ''}\n${tag}`)) return [];
    const at = tag.indexOf('className=');
    const value = at === -1 ? '' : tag.slice(at + 'className='.length);
    if (SCALE_CLASS.test(value)) return [];
    if (value.startsWith('{') && namesIn(bracedExpression(value, 0)).some((used) => scales.has(used))) return [];
    return [
      { line, text: `<${match[1] ?? ''}>: use a text-* size of the scale, or say why with "raw-title: <reason>"` },
    ];
  });
}

/** Pills drawn by hand. `raw-button: <reason>` above or inside allows one. */
function rawButtons(source: string, pills: Set<string>): { line: number; from: string }[] {
  const lines = source.split('\n');
  return [...source.matchAll(/<button(?=[\s/>])/gu)].flatMap((match) => {
    const tag = openingTag(source, match.index);
    const line = source.slice(0, match.index).split('\n').length;
    const at = tag.indexOf('className={');
    const expression = at === -1 ? '' : bracedExpression(tag, at + 'className='.length);
    const constant = namesIn(expression).find((name) => pills.has(name));
    if (!tag.includes('rounded-full') && !constant) return [];
    if (/^\s*(?:\/\/|\*|\/\*)/u.test(lines[line - 1] ?? '')) return [];
    if (/raw-button: \S/u.test(`${lines[line - 2] ?? ''}\n${tag}`)) return [];
    return [{ line, from: constant ? ` (from ${constant})` : '' }];
  });
}

export function lintTokens(rootDir: string): TokenViolation[] {
  const base = resolve(rootDir);
  const files = globSync('**/*.tsx', { cwd: base }).toSorted();
  const violations: TokenViolation[] = [];
  const pills = new Map<string, Set<string>>();
  const scales = new Map<string, Set<string>>();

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
    for (const title of rawTitles(source, scaleNames(full, source, scales)))
      violations.push({
        file: relative(process.cwd(), full).replaceAll('\\', '/') || posix,
        line: title.line,
        rule: 'raw-title',
        text: title.text,
      });
    for (const { line, from } of rawButtons(source, pillNames(full, source, pills)))
      violations.push({
        file: relative(process.cwd(), full).replaceAll('\\', '/') || posix,
        line,
        rule: 'raw-button',
        text: `<button> pill${from}: use Button or IconButton from components/ui, or say why with "raw-button: <reason>"`,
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
