import { useEffect } from 'react';
import { PageGrid } from '../../apps/web/src/components/page-grid.tsx';
import { RecordNotes } from '../../apps/web/src/components/record-notes.tsx';
import { setCurrentRecord } from '../../apps/web/src/lib/current-record.ts';
import { copy, HelloPanel } from './ui.tsx';

export function HelloPage() {
  const record = { source: 'hello-greetings', id: '1', title: copy.greeting };
  useEffect(() => {
    setCurrentRecord({ source: 'hello-greetings', id: '1', title: copy.greeting });
    return () => setCurrentRecord(null);
  }, []);
  return (
    <PageGrid>
      <div className="col-span-6 flex flex-col gap-lg">
        <HelloPanel />
        <RecordNotes record={record} />
      </div>
    </PageGrid>
  );
}
