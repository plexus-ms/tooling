// The consumers of the templates: the repos under a directory that take a
// version. A consumer is updated in a scratch checkout of its origin's branch,
// never in its own checkout, on the branch the version lands on: the
// operations repo rides main, an app repo rides develop (§ 3 PLX-Delivery),
// and a package repo (its root answers say `publishes_packages`) is
// trunk-based on main (§ 5 PLX-Delivery). A repo without a marker, or that has
// not crossed over, is taken on the branch its checkout is on.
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
  /** The branch the version lands on: the expected one, or the checkout's own when the marker names none. */
  branch: string;
  expected?: 'main' | 'develop';
  /** The URL of `origin`, which the scratch clone is made from. */
  origin?: string;
  /** Why the consumer is left untouched this run, if it is. */
  skipped?: string;
}

/** The branch a consumer is updated on; undefined for a repo without a marker, and for one that has not crossed over, whose markers say nothing. */
export function expectedBranch(repo: Directory): Consumer['expected'] {
  if (!repo.declaration || repo.uncrossed) return undefined;
  if (isOperations(repo)) return 'main';
  return repo.config?.answers.publishes_packages === true ? 'main' : 'develop';
}

/** A consumer of the repo `dir`, named relative to `root`, before its origin is read. */
const consumerOf = (root: Directory, dir: Directory): Consumer => {
  const expected = expectedBranch(dir);
  return {
    path: dir.path,
    rel: relative(root.path, dir.path) || '.',
    branch: expected ?? dir.git?.branch ?? 'main',
    expected,
  };
};

/** Each consumer's origin, which the scratch clone is made from; one without is skipped. */
async function withOrigins(ctx: Context, consumers: Consumer[]): Promise<Consumer[]> {
  for (const c of consumers) {
    const origin = (await ctx.read('git', ['remote', 'get-url', 'origin'], { cwd: c.path }).catch(() => '')).trim();
    if (origin === '') c.skipped = 'no origin remote';
    else c.origin = origin;
  }
  return consumers;
}

/**
 * The repos under a scanned workspace (`overview` with git facets) that take a
 * version, in tree order: each git repo whose root marker names a version or
 * lists templates, or which carries a marker and tracks an answers file at its
 * root. A repo without an origin is skipped.
 */
export async function findRepos(ctx: Context, root: Directory): Promise<Consumer[]> {
  const found: Consumer[] = [];
  const visit = (dir: Directory) => {
    const marked = dir.config?.version !== undefined || dir.config?.templates !== undefined;
    if (dir.git && (marked || (dir.uncrossed && hasMarker(dir)))) found.push(consumerOf(root, dir));
    for (const child of dir.children) visit(child);
  };
  visit(root);
  return withOrigins(ctx, found);
}
