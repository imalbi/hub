import { isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/index.ts';
import { notes } from '../../db/schema.ts';
import type { ModuleSearchSource, SearchRow } from '../../core/module.ts';

function notesDigest(db: Db): string {
  const stats = db
    .select({
      n: sql<number>`count(*)`,
      u: sql<number>`coalesce(max(${notes.updatedAt}), 0)`,
      rc: sql<number>`count(${notes.removedAt})`,
      rm: sql<number>`coalesce(max(${notes.removedAt}), 0)`,
      len: sql<number>`coalesce(sum(length(${notes.text}) + length(${notes.forDay}) + length(coalesce(${notes.aboutTitle}, ''))), 0)`,
    })
    .from(notes)
    .get();
  return stats ? `${stats.n}:${stats.u}:${stats.rc}:${stats.rm}:${stats.len}` : '0';
}

function noteTitle(text: string): string {
  const firstLine = (text.split(/\r?\n/)[0] ?? '').trim();
  if (!firstLine) return 'Nota';
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

export function notesSearchSource(db: Db): ModuleSearchSource {
  return {
    version: () => notesDigest(db),
    rows(): SearchRow[] {
      return db
        .select({
          id: notes.id,
          text: notes.text,
          forDay: notes.forDay,
          aboutTitle: notes.aboutTitle,
        })
        .from(notes)
        .where(isNull(notes.removedAt))
        .all()
        .map((row) => ({
          id: row.id,
          title: noteTitle(row.text),
          text: [row.text, row.aboutTitle]
            .filter((part): part is string => typeof part === 'string' && part.length > 0)
            .join(' '),
          day: row.forDay,
          href: '/desk',
        }));
    },
  };
}
