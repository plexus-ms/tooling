// checkedMergeFile: a `MergeFile` whose clean merges are held to a check its
// caller gives. git merges lines and knows nothing of what they mean: where the
// template adds a line that the user already added elsewhere in the file, a key
// that a format allows once for one, the two changes lie apart, the merge is
// clean, and the file is no longer one its reader takes. The engine knows no
// format, so what a reader takes is the caller's to say, as a function of the
// file's path and its merged bytes; `planMerge` applies it to every file it
// merges where it is given one.
//
// A merge that the wrapped `MergeFile` reports conflicted is returned as it is,
// and the check is not asked. Nor is it where the merge is clean and the check
// accepts it. A clean merge the check refuses is made a conflict, where the
// check accepts both the current side and the new render: a file refused before
// the merge, or a render refused as the template ships it, is not the merge's
// doing, and the merge is returned as it is.
//
// The conflict is put at the template's changes as the merge applied them: the
// hunks of a line diff from the current side to the merge. A hunk whose undoing
// alone makes the check accept the file is one that the check refuses, and each
// such hunk goes between the markers `gitMergeFile` writes, the current side's
// lines first and the merge's after them, so that the rest stays merged. Where
// no hunk alone does, every hunk goes between markers. A side's last line that
// lacks a newline gains one before the marker that follows it. The file is then
// reported conflicted, like any conflict, and its markers tell a later merge
// that it is (git-merge-file.ts).
//
// The diff is the longest common subsequence of the lines between the two
// sides' common head and tail; bytes are taken as latin1, one character each,
// so that any bytes split into lines and come back as they were.
import { LABELS } from './git-merge-file.ts';
import type { MergeFile } from './types.ts';

/** Whether the merged content of the file at `path` is one its reader takes. */
export type MergeCheck = (path: string, bytes: Uint8Array) => boolean;

/** Lines from the current side's `a` to `aEnd`, exclusive, became the merge's from `b` to `bEnd`. */
interface Hunk {
  readonly a: number;
  readonly aEnd: number;
  readonly b: number;
  readonly bEnd: number;
}

/** `mergeFile`, its clean merges held to `check` as the header says. */
export function checkedMergeFile(mergeFile: MergeFile, check: MergeCheck): MergeFile {
  return async (sides) => {
    const merged = await mergeFile(sides);
    if (merged.conflicted || check(sides.path, merged.bytes)) return merged;
    if (!check(sides.path, sides.current) || !check(sides.path, sides.new)) return merged;
    const current = lines(sides.current);
    const result = lines(merged.bytes);
    const all = hunks(current, result);
    const refused = all.filter((h) => check(sides.path, bytes(assemble(current, result, all, new Set([h]), false))));
    const marked = new Set(refused.length > 0 ? refused : all);
    return { bytes: bytes(assemble(current, result, all, marked, true)), conflicted: true };
  };
}

/** The merge's lines with each hunk of `chosen` undone, or put between markers where `mark`. */
function assemble(
  current: readonly string[],
  result: readonly string[],
  all: readonly Hunk[],
  chosen: ReadonlySet<Hunk>,
  mark: boolean,
): string {
  let text = '';
  let at = 0;
  for (const h of all) {
    text += result.slice(at, h.b).join('');
    const ours = current.slice(h.a, h.aEnd).join('');
    const theirs = result.slice(h.b, h.bEnd).join('');
    if (!chosen.has(h)) text += theirs;
    else if (!mark) text += ours;
    else text += `<<<<<<< ${LABELS.current}\n${closed(ours)}=======\n${closed(theirs)}>>>>>>> ${LABELS.new}\n`;
    at = h.bEnd;
  }
  return text + result.slice(at).join('');
}

/** The hunks of a line diff from `a` to `b`, in order. */
function hunks(a: readonly string[], b: readonly string[]): Hunk[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let [aEnd, bEnd] = [a.length, b.length];
  while (aEnd > head && bEnd > head && a[aEnd - 1] === b[bEnd - 1]) [aEnd, bEnd] = [aEnd - 1, bEnd - 1];
  const [n, m] = [aEnd - head, bEnd - head];
  // The length of the longest common subsequence of the two middles from their lines i and j on.
  const common = new Uint32Array((n + 1) * (m + 1));
  const lcs = (i: number, j: number) => common[i * (m + 1) + j] ?? 0;
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      common[i * (m + 1) + j] =
        a[head + i] === b[head + j] ? lcs(i + 1, j + 1) + 1 : Math.max(lcs(i + 1, j), lcs(i, j + 1));
  const found: Hunk[] = [];
  let open: { a: number; b: number } | undefined;
  let [i, j] = [0, 0];
  const close = () => {
    if (open) found.push({ a: open.a, aEnd: head + i, b: open.b, bEnd: head + j });
    open = undefined;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[head + i] === b[head + j]) {
      close();
      [i, j] = [i + 1, j + 1];
      continue;
    }
    open ??= { a: head + i, b: head + j };
    if (j < m && (i === n || lcs(i, j + 1) >= lcs(i + 1, j))) j++;
    else i++;
  }
  close();
  return found;
}

/** The lines of `bytes`, each with its newline, the last one without where the file ends without. */
function lines(bytes: Uint8Array): string[] {
  return (
    Buffer.from(bytes)
      .toString('latin1')
      .match(/[^\n]*\n|[^\n]+$/g) ?? []
  );
}

const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'latin1'));

/** `text` with a newline after its last line where that lacks one. */
const closed = (text: string): string => (text === '' || text.endsWith('\n') ? text : `${text}\n`);
