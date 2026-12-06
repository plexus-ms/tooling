// The core's types: what `render` and `merge` take and return. Both are plain
// functions over in-memory trees; nothing here reads or writes a directory.
// Trees and the per-path maps are `Map`s; converting them to and from JSON or
// a directory is the shell's, the CLI around the core.
//
// A tree maps a relative path to an entry: its bytes and its mode. Paths are
// POSIX, separated by `/`, with no leading `./`, no leading or trailing `/` and
// no `.` or `..` part. A mode is a POSIX mode as `lstat` gives it, so that its
// type bits (`MODE_TYPE`) say what the entry is:
//
//   REGULAR    a file; its bytes are its content, carried as they are, line
//              endings included; of its permission bits only one means
//              anything to the engine: executable when its owner may execute
//              it (0o100), as git decides
//   SYMLINK    a symbolic link; its bytes are the link's target. A template
//              holding one is an error, and `merge` never writes or deletes
//              through one in the current tree
//   DIRECTORY  a directory that holds nothing; its bytes are empty. A directory
//              that holds entries is implied by their paths and need not be
//              listed
//
// Reducing a file's mode to that bit is `render`'s, when it writes an entry
// (files.ts): a rendered tree holds files of mode 0o100644 or 0o100755 only.
// `merge` compares a current file, whose mode comes from a directory, with them
// by the bit alone, and writes a render's mode with the bit merged (merge.ts).
//
// A template is a tree too: its manifest at `template.yml` and the files it
// renders below `files/`. The manifest's format is stated in manifest.ts; the
// reader turns it into a `Manifest`.
//
// Answers are one flat namespace of JSON values by name. `render` takes the
// given answers and returns the resolved ones: the answers to the questions the
// templates own, given or defaulted, without the questions `when` skipped. A
// given answer no template owns or reads is listed as unused, and is no error.
// Which answers each template sees, and in what order the templates resolve,
// is render.ts's.
//
// Besides answers, templates see variables. Their names start with `_`, which
// no question or read may take: `_templates`, the names of the templates
// rendered together, sorted by name, and those of the template's own
// `variables.json` (manifest.ts, render.ts).
//
// `render` reports what went wrong as data: every error it found, each a
// sentence for a person with the template, the path and the question it
// concerns where there is one. An error between two templates, a question both
// declare, a path both write, a cycle of reads or a read of a question its
// owner skips, names one in `template` and the other in `other`, and its
// message names both; render.ts says which is which. A render with errors writes nothing:
// its tree, its files and its birth commands are empty.
//
// Each rendered path has an owner, the template that wrote it, and a policy:
// `merge` (the default) or `born-once`, written only at birth, where neither
// the old render nor the current directory holds the path, and never touched
// or deleted after; or `birth-only`, a born-once path that is written at a
// birth alone, where the old render holds nothing, so that an update never adds
// it to a directory that was born before the template had it. `merge` takes the policies of both renders, the old one's
// for the paths only it has.
//
// `merge` takes three trees, the old render, the new render and the current
// directory, and returns the current tree with the merge applied, and one
// report entry per path it touched. The rules are the core's, the merge of one
// file's text is the injected `MergeFile`: the real one calls `git merge-file`,
// a fake stands in for it in tests. The core calls it only for a path that the
// new render and the current tree both hold as a file, whose bytes differ from
// each other and from the old render's (empty bytes where the old render lacks
// the path), and only when none of the three is binary, which the core decides.
// A side that lacks the file never reaches it, and modes stay with the core.
// It returns the merged bytes and whether they hold a conflict, which it
// detects by its own label lines.

/** The bits of a mode that say what an entry is. */
export const MODE_TYPE = 0o170000;
/** A file's type bits. */
export const REGULAR = 0o100000;
/** An empty directory's type bits. */
export const DIRECTORY = 0o040000;
/** A symbolic link's type bits. */
export const SYMLINK = 0o120000;

/** The one bit of a file's mode the engine carries: its owner may execute it, as git decides. */
const EXECUTABLE = 0o100;

/** Whether a file of `mode` is executable, by its owner's bit alone. */
export const isExecutable = (mode: number): boolean => (mode & EXECUTABLE) !== 0;

/** A file's mode as the engine writes it: 0o100755 where executable, else 0o100644. */
export const fileMode = (executable: boolean): number => REGULAR | (executable ? 0o755 : 0o644);

/** One entry of a tree: its bytes and its mode. */
export interface Entry {
  readonly bytes: Uint8Array;
  readonly mode: number;
}

/** A directory's content in memory, by relative path. */
export type Tree = ReadonlyMap<string, Entry>;

/** Answers by name, each a JSON value. */
export type Answers = Readonly<Record<string, unknown>>;

/** How `merge` treats a path. */
export type Policy = 'merge' | 'born-once' | 'birth-only';

/** The six types an answer is cast to. */
export type QuestionType = 'str' | 'int' | 'float' | 'bool' | 'yaml' | 'json';

/** A question a template owns, as its manifest declares it. A field the manifest leaves out is absent. */
export interface Question {
  readonly name: string;
  readonly type?: QuestionType;
  /** Present when the manifest gives one, even as `null`. */
  readonly default?: unknown;
  readonly help?: string;
  readonly when?: boolean | string;
  readonly validator?: string;
  /** A list of values, a map of label to value in the manifest's order, or Jinja that renders one. */
  readonly choices?: string | readonly unknown[] | ReadonlyMap<string, unknown>;
}

/** An answer a template uses but does not own. Without a default it is required. */
export interface Read {
  readonly name: string;
  /** Present when the manifest gives one, even as `null`. */
  readonly default?: unknown;
}

/** A template's manifest, read from its `template.yml`. */
export interface Manifest {
  readonly name: string;
  /** In the order the manifest declares them. */
  readonly questions: readonly Question[];
  readonly reads: readonly Read[];
  /** By source path below `files/`, as it is written there; a path not listed is `merge`. */
  readonly policies: ReadonlyMap<string, Policy>;
  /**
   * By source path below `files/`, as it is written there: the variable whose list the file is rendered once per item
   * of, with `_item` bound to the item; a path not listed is rendered once.
   */
  readonly each: ReadonlyMap<string, string>;
  /** Each an argument vector, its first element the program. */
  readonly birth: readonly (readonly string[])[];
}

/** One thing that kept `render` from producing a tree. */
export interface RenderError {
  readonly message: string;
  /** The template's name; where its manifest yields none, its position in the list, `#1` for the first. */
  readonly template?: string;
  /** A path in the template's tree, such as `files/a.txt.jinja` or `template.yml`. */
  readonly path?: string;
  readonly question?: string;
  /** The second template, where the error is between two. */
  readonly other?: string;
}

/** Who wrote a rendered path, and how `merge` treats it. */
export interface Origin {
  readonly template: string;
  readonly policy: Policy;
}

/** A birth command, by the template that declares it. */
export interface BirthCommand {
  readonly template: string;
  readonly command: readonly string[];
}

/** What `render` returns. */
export interface RenderResult {
  readonly tree: Tree;
  readonly answers: Answers;
  /** The names of given answers that no template owns or reads. */
  readonly unused: readonly string[];
  /** Every path of `tree`, with its owner and policy. */
  readonly files: ReadonlyMap<string, Origin>;
  /** In the order the templates were given, each template's in its manifest's order. */
  readonly birth: readonly BirthCommand[];
  readonly errors: readonly RenderError[];
}

/** Each rendered path's policy, as a render's `files` gives it. */
export type Policies = ReadonlyMap<string, { readonly policy: Policy }>;

/** What `merge` takes: two renders' trees and policies, and the current tree. */
export interface MergeInput {
  readonly old: Tree;
  readonly new: Tree;
  readonly current: Tree;
  readonly files: { readonly old: Policies; readonly new: Policies };
}

/** What happened to a path. */
export type Outcome = 'clean' | 'added' | 'deleted' | 'conflicted' | 'kept';

/** One path `merge` touched. */
export interface MergeEntry {
  readonly path: string;
  readonly outcome: Outcome;
}

/** What `merge` returns. */
export interface MergeResult {
  /** The current tree with the merge applied. */
  readonly tree: Tree;
  /** In path order. */
  readonly report: readonly MergeEntry[];
}

/** The three sides of one file; a side that lacks the file is empty bytes. */
export interface FileSides {
  readonly path: string;
  readonly old: Uint8Array;
  readonly new: Uint8Array;
  readonly current: Uint8Array;
}

/** The merged bytes of one file, and whether they hold a conflict. */
export interface MergedFile {
  readonly bytes: Uint8Array;
  readonly conflicted: boolean;
}

/** The three-way merge of one file. */
export type MergeFile = (sides: FileSides) => Promise<MergedFile>;
