// The consumers of the templates: the repos under a directory that take a
// version. A consumer is updated in a scratch checkout of its origin's branch,
// never in its own checkout, on the branch the version lands on: the default
// branch of its origin, whatever kind of repo it is. A repo without a marker,
// or that has not crossed over, is taken on the branch its checkout is on.
//
// The default branch is what origin says its HEAD is, asked with
// `git ls-remote --symref origin HEAD`: one call per repo, which works in a
// fresh CI checkout and with any forge, and never reads what the checkout
// remembers of origin. A repo whose origin does not answer, or whose HEAD names
// no existing branch, is skipped, never guessed from the branch it is on or
// from a name.
//
// `findRepos` finds them for `plx update`: every git repo whose root marker
// names a version or lists templates, and every one that carries a marker and
// still tracks an answers file at its root, which `update` refuses, pointing to
// the crossover runbook.
import { relative } from 'node:path';
import type { Context } from './context.ts';
import { type Directory, hasMarker } from './model.ts';

export interface Consumer {
  path: string;
  rel: string;
  /** The branch the version lands on: origin's default branch, or the checkout's own for a repo that has not crossed over. */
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

/** The default branch origin says, or why it cannot be told. */
async function defaultBranch(ctx: Context, cwd: string): Promise<{ branch: string } | { why: string }> {
  let said: string;
  try {
    said = await ctx.read('git', ['ls-remote', '--symref', 'origin', 'HEAD'], { cwd });
  } catch {
    return { why: 'origin did not answer when asked for its default branch; check the access to it, then re-run' };
  }
  const branch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(said)?.[1];
  return branch
    ? { branch }
    : {
        why: "origin's HEAD names no existing branch, so it has no default branch; set the default branch on the forge, then re-run",
      };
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
        const answer = await defaultBranch(ctx, c.path);
        if ('branch' in answer) c.branch = answer.branch;
        else c.skipped = answer.why;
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
 * root. A repo without an origin, or whose origin does not say a default
 * branch, is skipped.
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
