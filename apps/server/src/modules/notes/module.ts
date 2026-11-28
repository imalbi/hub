import { defineModule } from '../../core/module.ts';
import { createNotes } from './notes.ts';
import { createNotesRouter } from './router.ts';

export const notesModule = defineModule({
  name: 'notes',
  coreDb: true,
  create({ db, capabilities }) {
    const notes = createNotes(db);
    capabilities.register('extractionNotes', { read: (id) => notes.extraction(id), list: () => notes.open() });
    return { router: createNotesRouter(notes) };
  },
});
