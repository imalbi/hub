import { defineModule } from '../../core/module.ts';
import { createNotes } from './notes.ts';
import { createNotesRouter } from './router.ts';
import { notesSearchSource } from './search.ts';

export const notesModule = defineModule({
  name: 'notes',
  benefit: 'i post-it e i promemoria con la data',
  coreDb: true,
  personalData: { label: 'Post-it', holds: 'Note e promemoria' },
  create({ db, capabilities }) {
    const notes = createNotes(db);
    capabilities.register('extractionNotes', { read: (id) => notes.extraction(id), list: () => notes.open() });
    return { router: createNotesRouter(notes), search: notesSearchSource(db) };
  },
});
