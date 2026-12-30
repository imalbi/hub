import type { fieldIssues } from '../lib/peer-error.ts';
import { startsWith } from './path.ts';
import type { Path } from './schema-fields.ts';

export type FieldIssueData = ReturnType<typeof fieldIssues>[number];

export type IssueCopy = {
  required: () => string;
  minNumber: (value: number) => string;
  maxNumber: (value: number) => string;
  gtNumber: (value: number) => string;
  ltNumber: (value: number) => string;
  minChars: (count: number) => string;
  maxChars: (count: number) => string;
  minItems: (count: number) => string;
  maxItems: (count: number) => string;
  integer: () => string;
  number: () => string;
  url: () => string;
  email: () => string;
  choice: () => string;
  invalid: () => string;
  dupProfile: (id: string) => string;
  secondaryPrimary: () => string;
  secondaryNodeId: () => string;
  primaryOnlySecondary: () => string;
};

const isIndex = (segment: string | undefined) => segment !== undefined && /^\d+$/.test(segment);

function formatKnownMessage(message: string, copy: IssueCopy): string | null {
  const dup = /^Duplicate cloud profile id:\s*(.+)$/.exec(message);
  if (dup?.[1]) return copy.dupProfile(dup[1].trim());
  if (message === 'server.role "secondary" needs server.primary') return copy.secondaryPrimary();
  if (message === 'a secondary needs its own server.nodeId') return copy.secondaryNodeId();
  if (message === 'server.primary is only for server.role "secondary"') return copy.primaryOnlySecondary();
  return null;
}

/** Turns a server issue into Italian text. A module writes its own custom messages in Italian: they pass as they are. */
export function formatIssue(issue: FieldIssueData, copy: IssueCopy): string {
  const custom = formatKnownMessage(issue.message, copy);
  if (custom !== null) return custom;

  switch (issue.code) {
    case 'invalid_type':
      if (/\breceived (?:undefined|null)\b/i.test(issue.message)) return copy.required();
      if (issue.expected === 'int') return copy.integer();
      if (issue.expected === 'number') return copy.number();
      return copy.invalid();
    case 'too_small':
      if (typeof issue.minimum === 'number') {
        const inclusive = issue.inclusive ?? true;
        if (issue.origin === 'string')
          return inclusive && issue.minimum === 1 ? copy.required() : copy.minChars(issue.minimum);
        if (issue.origin === 'array') return copy.minItems(issue.minimum);
        if (issue.origin === 'number' || issue.origin === 'int')
          return inclusive ? copy.minNumber(issue.minimum) : copy.gtNumber(issue.minimum);
      }
      return copy.invalid();
    case 'too_big':
      if (typeof issue.maximum === 'number') {
        const inclusive = issue.inclusive ?? true;
        if (issue.origin === 'string') return copy.maxChars(issue.maximum);
        if (issue.origin === 'array') return copy.maxItems(issue.maximum);
        if (issue.origin === 'number' || issue.origin === 'int')
          return inclusive ? copy.maxNumber(issue.maximum) : copy.ltNumber(issue.maximum);
      }
      return copy.invalid();
    case 'invalid_format':
      if (issue.format === 'url') return copy.url();
      if (issue.format === 'email') return copy.email();
      return copy.invalid();
    case 'invalid_value':
      return copy.choice();
    case undefined:
    case 'custom':
      // Zod's own text for a check without a message.
      return issue.message === 'Invalid input' ? copy.invalid() : issue.message;
    default:
      return copy.invalid();
  }
}

export function joinUniqueIssues(issues: readonly FieldIssueData[], copy: IssueCopy): string | undefined {
  const unique = [...new Set(issues.map((issue) => formatIssue(issue, copy)))];
  return unique.length > 0 ? unique.join(' ') : undefined;
}

const isCellIssueOf = (issuePath: readonly string[], tablePath: Path) =>
  issuePath.length >= tablePath.length + 2 && startsWith(issuePath, tablePath) && isIndex(issuePath[tablePath.length]);

/** Formats deduplicated errors belonging to a field; for `rows`, cell errors are routed to their cells instead. */
export function issueTextForField(
  issues: readonly FieldIssueData[],
  fieldPath: Path,
  isRows: boolean,
  copy: IssueCopy,
): string | undefined {
  const matched = issues.filter(
    (issue) => startsWith(issue.path, fieldPath) && (!isRows || !isCellIssueOf(issue.path, fieldPath)),
  );
  return joinUniqueIssues(matched, copy);
}

export function issueTextForCell(
  issues: readonly FieldIssueData[],
  tablePath: Path,
  rowIndex: number,
  columnKey: string,
  copy: IssueCopy,
): string | undefined {
  const cellPath = [...tablePath, String(rowIndex), columnKey];
  return joinUniqueIssues(
    issues.filter((issue) => startsWith(issue.path, cellPath)),
    copy,
  );
}
