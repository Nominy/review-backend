import type { Change } from './types';

export type PlainEdit = 'insert-comma' | 'delete-comma' | 'add-terminal' | 'spacing';

/** Only constrain a single provable, plain surface edit. Markup, numeric punctuation,
 * word splitting, replacements and multi-site edits retain the ordinary catalog. */
export function describeLocalEdit(change: Change) {
  const detail = change.evidenceDetail;
  if (change.type !== 'TEXT CHANGE' || detail?.kind !== 'text-diff') {
    return { evidence: { type: change.type, description: change.description, detail }, surface: undefined };
  }
  const { before, after } = detail;
  const a = Array.from(before), b = Array.from(after);
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  const removed = a.slice(start, a.length - end).join(''), inserted = b.slice(start, b.length - end).join('');
  const left = a.slice(0, start).join(''), right = a.slice(a.length - end).join('');
  let surface: PlainEdit | undefined;
  if (!/[\[\]{}<>*]/u.test(before) && !/[\[\]{}<>*]/u.test(after)) {
    if (/\p{L}$/u.test(left) && /^\s+\p{L}/u.test(right)) {
      if (!removed && inserted === ',') surface = 'insert-comma';
      else if (!inserted && removed === ',') surface = 'delete-comma';
    }
    if (!removed && /^[.!?]$/u.test(inserted) && !right.trim() && /\p{L}$/u.test(left)) surface = 'add-terminal';
    if ((removed || inserted) && /^\s*$/u.test(removed) && /^\s*$/u.test(inserted) &&
        (/\s$/u.test(left) || /^\s/u.test(right) || /\p{N}$/u.test(left) && /^[%‰°]/u.test(right)) &&
        !/[-–—]$/u.test(left) && !/^[-–—]/u.test(right)) surface = 'spacing';
  }
  return { surface, evidence: { type: change.type, L1: before, L2: after,
    edit: { offsetCodePoints: start, removed, inserted, atEnd: !right.trim() } } };
}
