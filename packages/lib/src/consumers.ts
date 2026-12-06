// The consumers of the templates: the repos under a directory that take a
// version. A consumer is updated in a scratch checkout of its origin's branch,
// never in its own checkout, on the branch the version lands on: the default
// branch of its origin, whatever kind of repo it is. A repo without a marker,
// or that has not crossed over, is taken on the branch its checkout is on.
//
// The default branch is read from `origin/HEAD` of the checkout, which costs
// no call, and failing that from origin's own HEAD (`git ls-remote --symref`),
// which works in a fresh CI checkout, where git records no `origin/HEAD`, and
// with any forge. The checkout's record goes stale when the default branch
// changes on the forge, until `git remote set-head origin -a` is run; `update`
// notices when the recorded branch is gone from origin and skips the repo,
// saying so. A repo whose default branch neither tells is skipped, never
// guessed from the branch it is on or from a name.
//
// `findRepos` finds them for `plx update`: every git repo whose root marker
// names a version or lists templates, and every one that carries a marker and
// still tracks an answers file at its root, which `update` refuses, pointing to
// the crossover runbook.
import { relative } from 'node:path';
import type { Context } from './context.ts';
import { type Directory, hasMarker, isOperations } from './model.ts';

export interface Consumer {
  path: string;
  rel: string;
  /** The branch the version lands on: origin's default branch, or the checkout's own when the marker names none. */
  branch: string;
  /** The URL of `origin`, which the scratch clone is made from. */
  origin?: string;
  /** Why the consumer is left untouched this run, if it is. */
  skipped?: string;
}

/** Whether the version lands on origin's default branch: the repo has crossed over to the markers. */
const landsOnDefault = (repo: Directory): boolean => repo.declaration !== undefined && !repo.uncrossed;

/** A consumer of the repo `dir`, named relative to `root`, before its origin is read. */
const consumerOf = (root: Directory, dir: Directory): Consumer & { onDefault: boolean } => ({
  path: dir.path,
  rel: relative(root.path, dir.path) || '.',
  branch: dir.git?.branch ?? 'main',
  onDefault: landsOnDefault(dir),
});

/** What `git remote set-head origin -a` does, to be told to whoever is skipped. */
const SET_HEAD = '`git remote set-head origin -a` records it';

/** The default branch of origin: as the checkout records it, else as origin says; undefined when neither does. */
async function defaultBranch(ctx: Context, cwd: string): Promise<string | undefined> {
  const recorded = (
    await ctx.read('git', ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'], { cwd }).catch(() => '')
  ).trim();
  if (recorded.startsWith('origin/')) return recorded.slice('origin/'.length);
  const said = await ctx.read('git', ['ls-remote', '--symref', 'origin', 'HEAD'], { cwd }).catch(() => '');
  return /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(said)?.[1];
}

/** Each consumer's origin, which the scratch clone is made from, and the default branch it lands on; one without either is skipped. */
async function withOrigins(ctx: Context, consumers: (Consumer & { onDefault: boolean })[]): Promise<Consumer[]> {
  const found: Consumer[] = [];
  for (const { onDefault, ...c } of consumers) {
    const origin = (await ctx.read('git', ['remote', 'get-url', 'origin'], { cwd: c.path }).catch(() => '')).trim();
    if (origin === '') c.skipped = 'no origin remote';
    else {
      c.origin = origin;
      if (onDefault) {
        const branch = await defaultBranch(ctx, c.path);
        if (branch) c.branch = branch;
        else
          c.skipped = `the default branch of origin cannot be determined: the checkout records none and origin does not say (is it reachable?); ${SET_HEAD}, or fix the access, then re-run`;
      }
    }
    found.push(c);
  }
  return found;
}

/**
 * The repos under a scanned workspace (`overview` with git facets) that take a
 * version, in tree order: each git repo whose root marker names a version or
 * lists templates, or which carries a marker and tracks an answers file at its
 * root. A repo without an origin is skipped.
 */
export async function findRepos(ctx: Context, root: Directory): Promise<Consumer[]> {
  const found: (Consumer & { onDefault: boolean })[] = [];
  const visit = (dir: Directory) => {
    const marked = dir.config?.version !== undefined || dir.config?.templates !== undefined;
    if (dir.git && (marked || (dir.uncrossed && hasMarker(dir)))) found.push(consumerOf(root, dir));
    for (const child of dir.children) visit(child);
  };
  visit(root);
  return withOrigins(ctx, found);
}
