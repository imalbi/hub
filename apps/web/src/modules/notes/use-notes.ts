import { useMutation } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { toast } from '../../components/ui/toast-stack.tsx';
import { useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import type { Note } from './days.ts';

const UNDO_MS = 8000;

/** The open post-its, live: every page that shows them stays in step without a refetch. */
export function useNotes() {
  const trpc = useTRPC();
  return useSubscription(trpc.notes.onOpen.subscriptionOptions());
}

export function useNoteActions() {
  const trpc = useTRPC();
  const remove = useMutation(trpc.notes.remove.mutationOptions());
  const restore = useMutation(trpc.notes.restore.mutationOptions());
  const edit = useMutation(trpc.notes.edit.mutationOptions());
  const moveEdit = useMutation(trpc.notes.edit.mutationOptions({ meta: { inlineError: true } }));
  return {
    edit: (note: Note, text: string) => edit.mutateAsync({ id: note.id, text }),
    moveToDay: async (note: Note, forDay: string, message: string) => {
      const previousDay = note.forDay;
      await moveEdit.mutateAsync({ id: note.id, text: note.text, forDay });
      toast(message, {
        id: 'notes-move-undo',
        duration: UNDO_MS,
        action: {
          label: m.notes_undo(),
          ariaLabel: m.notes_undo_named({ text: note.text }),
          onClick: () =>
            void moveEdit.mutateAsync({ id: note.id, text: note.text, forDay: previousDay }).catch(() => {
              toast.error(m.notes_error());
            }),
        },
      });
    },
    remove: async (note: Note) => {
      await remove.mutateAsync({ id: note.id });
      toast(m.notes_removed(), {
        id: 'notes-undo',
        duration: UNDO_MS,
        action: {
          label: m.notes_undo(),
          ariaLabel: m.notes_undo_named({ text: note.text }),
          onClick: () => void restore.mutateAsync({ id: note.id }),
        },
      });
    },
    restore: async (id: string) => {
      await restore.mutateAsync({ id });
      toast.dismiss('notes-undo');
    },
  };
}
