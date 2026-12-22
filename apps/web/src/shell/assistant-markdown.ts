import { createElement, type ReactNode } from 'react';

const INLINE_BOLD = /\*\*((?:(?!\*\*).)+)\*\*/g;
const UNORDERED_ITEM = /^\s*[-*]\s+(.+)$/;
const ORDERED_ITEM = /^\s*(\d+)\.\s+(.+)$/;

function parseInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let matchIndex = 0;
  for (const match of text.matchAll(INLINE_BOLD)) {
    const start = match.index ?? 0;
    if (start > lastIndex) nodes.push(text.slice(lastIndex, start));
    nodes.push(
      createElement('strong', { key: `${keyPrefix}-b-${matchIndex++}`, className: 'font-semibold' }, match[1]),
    );
    lastIndex = start + match[0].length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes.length > 0 ? nodes : [text];
}

function flushLines(blocks: ReactNode[], lines: string[], keyPrefix: string) {
  if (lines.length === 0) return;
  const children: ReactNode[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) children.push(createElement('br', { key: `${keyPrefix}-br-${i}` }));
    children.push(...parseInline(lines[i] ?? '', `${keyPrefix}-l-${i}`));
  }
  blocks.push(createElement('p', { key: keyPrefix, className: 'm-0' }, ...children));
  lines.length = 0;
}

function flushList(
  blocks: ReactNode[],
  list: { ordered: boolean; start?: number; items: string[] } | null,
  keyPrefix: string,
) {
  if (!list || list.items.length === 0) return;
  const tag = list.ordered ? 'ol' : 'ul';
  const listClass = list.ordered ? 'm-0 list-decimal pl-lg space-y-2xs' : 'm-0 list-disc pl-lg space-y-2xs';
  const children = list.items.map((item, index) =>
    createElement('li', { key: `${keyPrefix}-li-${index}` }, ...parseInline(item, `${keyPrefix}-li-${index}`)),
  );
  const start = list.start === 1 ? undefined : list.start;
  blocks.push(createElement(tag, { key: keyPrefix, className: listClass, start }, ...children));
}

/** Parses plain assistant text into React elements supporting bold, bullet/numbered lists, and line breaks. */
export function renderAssistantText(text: string): ReactNode[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  const paragraph: string[] = [];
  let list: { ordered: boolean; start?: number; items: string[] } | null = null;
  let blockIndex = 0;

  const endParagraph = () => {
    if (paragraph.length === 0) return;
    flushLines(blocks, paragraph, `p-${blockIndex++}`);
  };

  const endList = () => {
    if (!list) return;
    flushList(blocks, list, `list-${blockIndex++}`);
    list = null;
  };

  for (const line of lines) {
    if (/^\s*$/.test(line)) {
      endParagraph();
      endList();
      continue;
    }
    const ulMatch = UNORDERED_ITEM.exec(line);
    if (ulMatch?.[1] !== undefined) {
      endParagraph();
      if (list && list.ordered) endList();
      list ??= { ordered: false, items: [] };
      list.items.push(ulMatch[1]);
      continue;
    }
    const olMatch = ORDERED_ITEM.exec(line);
    if (olMatch?.[2] !== undefined) {
      endParagraph();
      if (list && !list.ordered) endList();
      list ??= { ordered: true, start: Number(olMatch[1]), items: [] };
      list.items.push(olMatch[2]);
      continue;
    }
    endList();
    paragraph.push(line);
  }

  endParagraph();
  endList();
  return blocks;
}

/** Renders assistant answers with safe inline bold, lists, and preserved line breaks. */
export function AssistantText({ text, className }: { text: string; className?: string }) {
  const classes = className ? `flex flex-col gap-xs break-words ${className}` : 'flex flex-col gap-xs break-words';
  return createElement('div', { className: classes }, ...renderAssistantText(text));
}
