import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';
import type { CapabilityRegistry, ExtractionRecord } from './capabilities.ts';
import type { ExtractionAdapter, ExtractionSource } from './extraction.ts';

function revision(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function target(record: ExtractionRecord) {
  return { source: record.source, id: record.id, title: record.title, revision: revision(record.snapshot) };
}

/** Return an ISO date boundary offset enough days back that mail listing covers `days` days. */
export function mailWindowStart(days = 14, now = new Date()): string {
  return new Date(now.getTime() - (days + 1) * 86_400_000).toISOString().slice(0, 10);
}

// Selection is explicit. This adapter never subscribes to inbox events or trusts identities in message text.
export function createExtractionAdapter(
  capabilities: CapabilityRegistry,
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): ExtractionAdapter {
  async function read(selection: {
    kind: 'mail' | 'note';
    source: string;
    id: string;
  }): Promise<ExtractionSource | null> {
    const jobs = capabilities.get('extractionJobs');
    if (selection.kind === 'note') {
      if (selection.source !== 'notes') return null;
      const note = capabilities.get('extractionNotes')?.read(selection.id);
      if (!note) return null;
      const linked = note.about?.source === 'lavoro-postings' ? jobs?.read(note.about.id) : null;
      const targets = linked ? [target(linked)] : [];
      return {
        ...selection,
        title: note.text.slice(0, 200),
        text: note.text,
        timezone,
        targets,
        revision: revision([note.snapshot, targets]),
      };
    }
    if (selection.source !== 'mail-messages') return null;
    const mail = capabilities.get('mail');
    const accounts = mail?.accounts().filter(({ account }) => selection.id.startsWith(`${account}:`));
    if (!mail || accounts?.length !== 1) return null;
    const account = accounts[0]?.account;
    if (!account) return null;
    const id = selection.id.slice(account.length + 1);
    const listing = await mail.listThreadEntries(account, mailWindowStart());
    // A bounded capability window cannot prove uniqueness after truncation.
    if (listing.truncated)
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Incomplete mail window; select a note instead' });
    const matches = listing.entries.filter((entry) => entry.mailbox === 'inbox' && entry.id === id);
    const entry = matches[0];
    if (matches.length !== 1 || !entry?.messageId) return null;
    if (listing.entries.filter((item) => item.messageId === entry.messageId).length !== 1) return null;
    const thread = mail.threadOf(listing.entries, entry.messageId);
    if (!thread) return null;
    const text = await mail.readMessageText(account, entry.folder ?? 'INBOX', id);
    if (!text || text.length > 12000) return null;
    const messageIds = thread.messages.flatMap((message) => (message.messageId ? [message.messageId] : []));
    const targets = (jobs?.linked(account, messageIds) ?? [])
      .map(target)
      .toSorted((a, b) => a.source.localeCompare(b.source) || a.id.localeCompare(b.id));
    return {
      ...selection,
      text,
      title: entry.subject.slice(0, 200) || id,
      timezone,
      targets,
      revision: revision({ account, entry, thread, text, targets }),
    };
  }
  return {
    read,
    async revision(ref) {
      if (ref.source === 'lavoro-postings') {
        const record = capabilities.get('extractionJobs')?.read(ref.id);
        return record ? target(record).revision : null;
      }
      const source = await read({ ...ref, kind: ref.source === 'notes' ? 'note' : 'mail' });
      return source?.revision ?? null;
    },
  };
}
