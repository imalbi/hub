import { z } from 'zod';
import { isDeckDevice } from '../../core/auth.ts';
import { recordRefSchema as ref, recordAboutSchema as about } from '../../core/record-ref.ts';
import { protectedProcedure, router } from '../../core/trpc.ts';
import { isDay, type Note, type NotesStore } from './notes.ts';

const text = z.string().trim().min(1).max(280);
const forDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isDay, 'Not a calendar day');
const id = z.string().min(1).max(64);
// `x-palette: false`: agents set it, the command palette does not draw a field for it.
const forClaude = z.boolean().optional().meta({
  description: 'True when the note is a check left for a later Claude session, not a reminder for the owner alone',
  'x-palette': false,
});
const stripAbout = (list: Note[]): Note[] => list.slice(0, 4).map((note) => ({ ...note, about: null }));

export function createNotesRouter(store: NotesStore) {
  return router({
    open: protectedProcedure
      .meta({
        label: 'Post-it aperti',
        description:
          'Read open Post-it notes and reminders (text and day). Use this to answer questions about reminders or today agenda.',
        assistantRead: true,
      })
      .query(({ ctx }) => (isDeckDevice(ctx.client) ? stripAbout(store.open()) : store.open())),
    about: protectedProcedure
      .input(ref)
      .query(({ ctx, input }) => (isDeckDevice(ctx.client) ? [] : store.about(input))),
    onOpen: protectedProcedure.subscription(async function* ({ ctx, signal }) {
      for await (const list of store.subscribe(signal)) yield isDeckDevice(ctx.client) ? stripAbout(list) : list;
    }),
    add: protectedProcedure
      .meta({
        propose: true,
        label: 'Aggiungi post-it',
        description:
          'Add a short note (1 to 280 characters) for a local calendar day, YYYY-MM-DD, today when omitted. Oggi shows it on that day and the days after, until it is removed. Use it to leave the owner a reminder for tomorrow. Set forClaude true when you leave a check for a later Claude session.',
      })
      .input(z.object({ text, forDay: forDay.optional(), forClaude, about: about.optional() }))
      .mutation(({ input, ctx }) =>
        store.add(input, ctx.client.kind === 'agent' ? `agent:${ctx.client.name}` : 'desk'),
      ),
    edit: protectedProcedure
      .meta({
        propose: true,
        label: 'Modifica post-it',
        description:
          'Change the text, and optionally the day (YYYY-MM-DD) and forClaude (a check left for a later Claude session), of an open note by its id. Omitted fields stay as they are.',
      })
      .input(z.object({ id, text, forDay: forDay.optional(), forClaude, about: about.nullable().optional() }))
      .mutation(({ input }) => store.edit(input)),
    remove: protectedProcedure
      .meta({
        propose: true,
        label: 'Stacca post-it',
        description: 'Remove a note by its id; restore brings it back',
      })
      .input(z.object({ id }))
      .mutation(({ input }) => store.setRemoved(input.id, true)),
    restore: protectedProcedure
      .meta({ label: 'Ripristina post-it', description: 'Bring back a note that was removed, by its id' })
      .input(z.object({ id }))
      .mutation(({ input }) => store.setRemoved(input.id, false)),
  });
}
