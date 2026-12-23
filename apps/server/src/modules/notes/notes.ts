import { randomUUID } from 'node:crypto';
import { desc, eq, isNull } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { Db } from '../../db/index.ts';
import { notes } from '../../db/schema.ts';
import { createLiveHub } from '../../core/live.ts';

import { localDay } from '../../core/day.ts';

/** True for a day that exists on the calendar, not just one that looks like a date. */
export function isDay(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

export type { RecordAbout as About } from '../../core/record-ref.ts';
import type { RecordAbout as About } from '../../core/record-ref.ts';
export type Note = {
  id: string;
  text: string;
  forDay: string;
  source: string;
  createdAt: number;
  forClaude: boolean;
  about: About | null;
};

export function createNotes(db: Db, now: () => Date = () => new Date()) {
  function read(): Note[] {
    return db
      .select()
      .from(notes)
      .where(isNull(notes.removedAt))
      .orderBy(desc(notes.createdAt), desc(notes.id))
      .all()
      .map((row) => ({
        id: row.id,
        text: row.text,
        forDay: row.forDay,
        source: row.source,
        createdAt: row.createdAt.getTime(),
        forClaude: row.forClaude,
        about:
          row.aboutSource && row.aboutId && row.aboutTitle
            ? { source: row.aboutSource, id: row.aboutId, title: row.aboutTitle }
            : null,
      }));
  }
  const live = createLiveHub(async () => read(), null);

  function existing(id: string) {
    const row = db.select().from(notes).where(eq(notes.id, id)).get();
    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Unknown note' });
    return row;
  }

  return {
    open: read,
    extraction(id: string) {
      const row = db.select().from(notes).where(eq(notes.id, id)).get();
      const note = read().find((item) => item.id === id);
      return row && note ? { text: note.text, about: note.about, snapshot: row } : null;
    },
    about: (ref: { source: string; id: string }) =>
      read().filter((note) => note.about?.source === ref.source && note.about.id === ref.id),
    subscribe: live.subscribe,
    async add(
      input: { text: string; forDay?: string | undefined; forClaude?: boolean | undefined; about?: About | undefined },
      source: string,
    ) {
      const at = now();
      const id = randomUUID();
      db.insert(notes)
        .values({
          id,
          text: input.text,
          forDay: input.forDay ?? localDay(at),
          source,
          forClaude: input.forClaude ?? false,
          aboutSource: input.about?.source ?? null,
          aboutId: input.about?.id ?? null,
          aboutTitle: input.about?.title ?? null,
          createdAt: at,
          updatedAt: at,
        })
        .run();
      await live.notify();
      return { id };
    },
    async edit(input: {
      id: string;
      text: string;
      forDay?: string | undefined;
      forClaude?: boolean | undefined;
      about?: About | null | undefined;
    }) {
      const row = existing(input.id);
      db.update(notes)
        .set({
          text: input.text,
          forDay: input.forDay ?? row.forDay,
          forClaude: input.forClaude ?? row.forClaude,
          updatedAt: now(),
          ...(input.about === undefined
            ? {}
            : {
                aboutSource: input.about?.source ?? null,
                aboutId: input.about?.id ?? null,
                aboutTitle: input.about?.title ?? null,
              }),
        })
        .where(eq(notes.id, input.id))
        .run();
      await live.notify();
    },
    async setRemoved(id: string, removed: boolean) {
      existing(id);
      db.update(notes)
        .set({ removedAt: removed ? now() : null })
        .where(eq(notes.id, id))
        .run();
      await live.notify();
    },
  };
}

export type NotesStore = ReturnType<typeof createNotes>;
