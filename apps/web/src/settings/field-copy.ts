import { m } from '../paraglide/messages.js';
import type { IssueCopy } from './issue-text.ts';

export const issueCopy: IssueCopy = {
  required: () => m.settings_issue_required(),
  minNumber: (value) => m.settings_issue_min_number({ value }),
  maxNumber: (value) => m.settings_issue_max_number({ value }),
  gtNumber: (value) => m.settings_issue_gt_number({ value }),
  ltNumber: (value) => m.settings_issue_lt_number({ value }),
  minChars: (count) => m.settings_issue_min_chars({ count }),
  maxChars: (count) => m.settings_issue_max_chars({ count }),
  minItems: (count) => m.settings_issue_min_items({ count }),
  maxItems: (count) => m.settings_issue_max_items({ count }),
  integer: () => m.settings_issue_int(),
  number: () => m.settings_issue_number(),
  url: () => m.settings_issue_url(),
  email: () => m.settings_issue_email(),
  choice: () => m.settings_issue_choice(),
  invalid: () => m.settings_issue_invalid(),
  dupProfile: (id) => m.settings_issue_dup_profile({ id }),
  secondaryPrimary: () => m.settings_issue_secondary_primary(),
  secondaryNodeId: () => m.settings_issue_secondary_node_id(),
  primaryOnlySecondary: () => m.settings_issue_primary_only_secondary(),
};

export const tagCopy = {
  limit: m.settings_tags_limit(),
  create: (text: string) => m.settings_tags_create({ text }),
  alreadyHere: (name: string) => m.settings_tags_already({ name }),
  manyAlreadyHere: (count: number) => m.settings_tags_many_already({ count }),
  isLabelled: (value: string, label: string) => m.settings_tags_labelled({ value, label }),
  added: (name: string) => m.settings_tags_added({ name }),
  addedMany: (count: number) => m.settings_tags_added_many({ count }),
  invalid: (count: number) => m.settings_tags_invalid({ count }),
  duplicates: (count: number) => m.settings_tags_duplicates({ count }),
  removed: (name: string) => m.settings_tags_removed({ name }),
  editing: (value: string) => m.settings_tags_editing({ value }),
  cleared: m.settings_tags_cleared(),
  remove: (name: string) => m.settings_tags_remove({ name }),
  lookingUp: m.settings_tags_lookup(),
  suggestions: (label: string) => m.settings_tags_suggestions({ label }),
  keys: m.settings_tags_keys(),
};
export const multiCopy = {
  filter: m.settings_multi_filter(),
  selectAll: m.settings_multi_all(),
  selectNone: m.settings_multi_none(),
  none: m.settings_multi_nothing(),
};
