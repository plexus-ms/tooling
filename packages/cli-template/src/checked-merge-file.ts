// checkedMergeFile: a `MergeFile` whose merges are held to a check its caller
// gives. git merges lines and knows nothing of what they mean: where the
// template adds a line that the user already added elsewhere in the file, a key
// that a format allows once for one, the two changes lie apart, git merges them
// without a conflict, and the file is no longer one its reader takes. The
// engine knows no format, so what a reader takes is the caller's to say, as a
// function of the file's path and its merged bytes; `planMerge` applies it to
// every file it merges where it is given one.
//
// A merge is refused where the check refuses it; one that git conflicts on
// where the check refuses it with git's conflicts resolved to either side, each
// conflict to the current side and each to the new render. A merge that is not
// refused is returned as git made it. A refused merge is returned as git made it
// too where the check refuses the current side or the new render already: that
// is not the merge's doing. So is a conflicted merge whose conflicts are not
// closed as git closes them.
//
// Otherwise the template's changes that the check refuses are put between
// conflict markers. They are the hunks of a line diff from the current side to
// the merge, in which each of git's conflicts stands as one line of its own, so
// that it falls into a hunk and never matches a line of the current side. A
// hunk whose undoing alone makes the check accept the merge, git's conflicts
// resolved to the current side, is one the check refuses; where no hunk alone
// does, every hunk is. Each such hunk goes between the markers `gitMergeFile`
// writes, the current side's lines first and the merge's after them, with any of
// git's conflicts inside it taken at its new render's side; every other hunk
// stays merged, and git's conflicts outside them stay as git wrote them. The
// markers end in the line ending of the current side's first line; a side's last
// line that lacks one gains it before the marker that follows. The file is then
// reported conflicted, like any conflict, and its markers tell a later merge that
// it is (git-merge-file.ts).
//
// The diff is the longest common subsequence of the lines between the two
// sides' common head and tail, which costs memory as the product of their
// lengths and a check per hunk. Above DIFF_LIMIT lines between head and tail,
// nothing is diffed and no hunk is tried: all of them go between one pair of
// markers. Bytes are taken as latin1, one character each, so that any bytes
// split into lines and come back as they were.
//
// What is not caught: a conflicted merge that the check takes with git's
// conflicts resolved to one side, though not to the other, is returned as git
// made it; the person who resolves it to the refused side meets the refusal.
// And where two changes each refuse the merge, no one of them alone undoes the
// refusal, so every hunk goes between markers, innocent ones included.
import { LABELS } from './labels.ts';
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

/** Above this many lines between the two sides' common head and tail, nothing is diffed (header). */
export const DIFF_LIMIT = 2000;

/** Stands for one of git's conflicts among the merge's lines: a character no latin1 text holds, and its index. */
const token = (k: number): string => `\u0100${k}\n`;

/** One of git's conflicts in the merge: its two sides, and its lines as git wrote them, markers included. */
interface Conflict {
  readonly current: string;
  readonly new: string;
  readonly raw: string;
}

/** `mergeFile`, its merges held to `check` as the header says. */
export function checkedMergeFile(mergeFile: MergeFile, check: MergeCheck): MergeFile {
  return async (sides) => {
    const accepts = (text: string) => check(sides.path, bytes(text));
    const merged = await mergeFile(sides);
    const result = lines(merged.bytes);
    const parsed = merged.conflicted ? conflicts(result) : { units: result, conflicts: [] };
    if (parsed === undefined) return merged;
    const { units, conflicts: found } = parsed;
    const resolve = (text: string, side: 'current' | 'new' | 'raw') =>
      text.replace(/\u0100(\d+)\n/g, (_, k: string) => found[Number(k)]?.[side] ?? '');
    const whole = units.join('');
    if (
      merged.conflicted
        ? accepts(resolve(whole, 'current')) || accepts(resolve(whole, 'new'))
        : check(sides.path, merged.bytes)
    )
      return merged;
    if (!check(sides.path, sides.current) || !check(sides.path, sides.new)) return merged;
    const current = lines(sides.current);
    const eol = current.find((line) => line.endsWith('\n'))?.endsWith('\r\n') ? '\r\n' : '\n';
    const { hunks: all, bounded } = diff(current, units);
    const refused = bounded ? [] : all.filter((h) => accepts(resolve(undo(current, units, h), 'current')));
    const marked = new Set(refused.length > 0 ? refused : all);
    let text = '';
    let at = 0;
    for (const h of all) {
      text += resolve(units.slice(at, h.b).join(''), 'raw');
      const theirs = units.slice(h.b, h.bEnd).join('');
      if (!marked.has(h)) text += resolve(theirs, 'raw');
      else
        text +=
          `<<<<<<< ${LABELS.current}${eol}${closed(current.slice(h.a, h.aEnd).join(''), eol)}=======${eol}` +
          `${closed(resolve(theirs, 'new'), eol)}>>>>>>> ${LABELS.new}${eol}`;
      at = h.bEnd;
    }
    text += resolve(units.slice(at).join(''), 'raw');
    return { bytes: bytes(text), conflicted: true };
  };
}

/** The merge's lines with one hunk undone, its conflicts left as tokens. */
function undo(current: readonly string[], units: readonly string[], h: Hunk): string {
  return [...units.slice(0, h.b), ...current.slice(h.a, h.aEnd), ...units.slice(h.bEnd)].join('');
}

/**
 * The merge's lines with each of git's conflicts as one token, and the
 * conflicts; nothing where a conflict is not closed as git closes it.
 */
function conflicts(result: readonly string[]): { units: string[]; conflicts: Conflict[] } | undefined {
  const units: string[] = [];
  const found: Conflict[] = [];
  const bare = (line: string) => line.replace(/\r?\n$/, '');
  for (let i = 0; i < result.length; i++) {
    const line = result[i] ?? '';
    if (bare(line) !== `<<<<<<< ${LABELS.current}`) {
      units.push(line);
      continue;
    }
    const separator = result.findIndex((l, j) => j > i && bare(l) === '=======');
    const end = result.findIndex((l, j) => j > separator && bare(l) === `>>>>>>> ${LABELS.new}`);
    if (separator < 0 || end < 0) return undefined;
    found.push({
      current: result.slice(i + 1, separator).join(''),
      new: result.slice(separator + 1, end).join(''),
      raw: result.slice(i, end + 1).join(''),
    });
    units.push(token(found.length - 1));
    i = end;
  }
  return { units, conflicts: found };
}

/** The hunks of a line diff from `a` to `b`, in order; one hunk over the whole middle where it exceeds DIFF_LIMIT. */
function diff(a: readonly string[], b: readonly string[]): { hunks: Hunk[]; bounded: boolean } {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let [aEnd, bEnd] = [a.length, b.length];
  while (aEnd > head && bEnd > head && a[aEnd - 1] === b[bEnd - 1]) [aEnd, bEnd] = [aEnd - 1, bEnd - 1];
  const [n, m] = [aEnd - head, bEnd - head];
  if (n + m > DIFF_LIMIT) return { hunks: [{ a: head, aEnd, b: head, bEnd }], bounded: true };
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
  return { hunks: found, bounded: false };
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

/** `text` with a line ending after its last line where that lacks one. */
const closed = (text: string, eol: string): string => (text === '' || text.endsWith('\n') ? text : `${text}${eol}`);
