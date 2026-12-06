// What `promote`, `release` and `plx-ci setup promote` share of talking to the remote: its name, the fetch of explicit refs, and which refs
// it has. Each fetch names the refs it compares by refspec, whatever the clone's configured refspec is (a single-branch
// or shallow clone, as a forge's checkout makes it, fetches `main` alone), and a failure carries git's own message.
import type { Context } from './context.ts';
import { run } from './effects.ts';
import { ExecError } from './io.ts';

/** The remote of the repo. */
export const REMOTE = 'origin';

/** What went wrong in a git command, in git's own words. */
const why = (error: unknown): string =>
  (error instanceof ExecError ? error.stderr.trim() : '') || (error instanceof Error ? error.message : String(error));

/**
 * Fetch `refspecs` of the remote into the checkout, also under --dry-run, where it changes remote-tracking refs and
 * their reflogs, and tags that were not there, and no branch, file or checked-out branch.
 */
export async function fetchRefs(ctx: Context, dir: string, refspecs: string[]): Promise<void> {
  await ctx.stage(run('git', ['fetch', REMOTE, ...refspecs], { cwd: dir })).catch((error: unknown) => {
    throw new Error(`git fetch ${REMOTE} failed: ${why(error)}`);
  });
}

/** The refs of the remote that match `patterns` (full names, or globs such as `refs/tags/*`), by name, with their objects. */
export async function remoteRefs(ctx: Context, dir: string, patterns: string[]): Promise<Map<string, string>> {
  const out = await ctx.read('git', ['ls-remote', REMOTE, ...patterns], { cwd: dir }).catch((error: unknown) => {
    throw new Error(`git ls-remote ${REMOTE} failed: ${why(error)}`);
  });
  return new Map(
    out
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t') as [string, string])
      .filter(([, name]) => !name.endsWith('^{}'))
      .map(([sha, name]) => [name, sha]),
  );
}
