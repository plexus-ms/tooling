// promote: move `env/<name>` on the remote to where its declared source is
// (§ 6.8 Decisions; § 3 PLX-Delivery). The environments, their branches and
// their sources are the declaration's (declaredEnvironments.ts); nothing here
// spells a branch or knows a name.
//
// In order:
//   1. read the declaration of the checkout's root marker, and refuse one that
//      is invalid or empty, and a name it does not declare
//   2. fetch `origin` (its branches, pruned), which is the one change to the
//      checkout, and to its remote-tracking refs alone, also under --dry-run
//   3. find the head of the source on the remote: `origin/main`, or
//      `origin/env/<other>`, which must exist already (promote that one first)
//   4. find the head of `env/<name>` on the remote, if it exists; refuse where
//      it is no ancestor of the source's head (no fast-forward), and stop where
//      it is the source's head already
//   5. say what will be pushed, ask, and push that commit to
//      `refs/heads/env/<name>` of origin, with no force and past the hooks
//
// The checkout's files, its branches and its checked-out branch are neither
// read nor changed, whichever branch it stands on and however dirty it is;
// only its root marker is read, as it is. The commit to push is named by its
// hash, so no local branch is made. The remote's own refusal of a push that
// is no fast-forward stands behind step 4, should the branch have moved in
// between. An `env/<name>` branch takes no commit of its own and has no
// override (§ 6.3 Decisions): nothing here forces anything.
import type { Context } from './context.ts';
import { declarationRefusal, readDeclaredEnvironments } from './declaredEnvironments.ts';
import { run } from './effects.ts';
import { UsageError } from './version.ts';

/** What a promotion did, or would do under --dry-run. */
export interface Promoted {
  environment: string;
  /** `env/<name>`. */
  branch: string;
  /** The branch it promotes from. */
  source: string;
  /** Where the branch was on the remote: null where it did not exist. */
  from: string | null;
  /** Where it is now: the head of the source. */
  to: string;
  /** The commits the move adds to the branch. */
  commits: number;
  outcome: 'created' | 'fast-forwarded' | 'unchanged';
}

const REMOTE = 'origin';

/** The commit a remote branch is at in the checkout's remote-tracking refs, or null where there is none. */
async function remoteHead(ctx: Context, dir: string, branch: string): Promise<string | null> {
  return ctx
    .read('git', ['rev-parse', '-q', '--verify', `refs/remotes/${REMOTE}/${branch}^{commit}`], { cwd: dir })
    .then((out) => out.trim())
    .catch(() => null);
}

/** Move `env/<name>` of the checkout at `dir` on the remote to the head of its source. */
export async function promote(ctx: Context, dir: string, name: string): Promise<Promoted> {
  const declared = await readDeclaredEnvironments(ctx, dir);
  const refusal = declarationRefusal(declared);
  if (refusal) throw new Error(refusal);
  const environment = declared.environments.find((e) => e.name === name);
  if (!environment)
    throw new UsageError(
      `${name} is no declared environment; the repo declares ${declared.environments.map((e) => e.name).join(', ')}`,
    );
  const { branch, source } = environment;

  await ctx.stage(run('git', ['fetch', '--quiet', '--prune', REMOTE], { cwd: dir }));
  const to = await remoteHead(ctx, dir, source);
  if (to === null)
    throw new Error(
      environment.promotesFrom === source
        ? `${REMOTE}/${source} not found: push the repo's default branch first`
        : `${source}, the source of ${branch}, is not on the remote yet; promote ${environment.promotesFrom} first`,
    );
  const from = await remoteHead(ctx, dir, branch);
  const count = async (range: string) =>
    Number((await ctx.read('git', ['rev-list', '--count', range], { cwd: dir })).trim());
  if (from === to) return { environment: name, branch, source, from, to, commits: 0, outcome: 'unchanged' };
  if (from !== null && (await count(`${to}..${from}`)) > 0)
    throw new Error(
      `${branch} is not an ancestor of ${source} on the remote, so moving it is no fast-forward: it holds commits ${source} does not; an \`env/\` branch only ever fast-forwards, so look at them with git before anything else`,
    );
  const commits = await count(from === null ? to : `${from}..${to}`);
  const result: Promoted = {
    environment: name,
    branch,
    source,
    from,
    to,
    commits,
    outcome: from === null ? 'created' : 'fast-forwarded',
  };

  const n = `${commits} ${commits === 1 ? 'commit' : 'commits'}`;
  ctx.say(
    from === null
      ? `create ${branch} on ${REMOTE} at ${to.slice(0, 7)}, the head of ${source}: ${n}`
      : `move ${branch} on ${REMOTE} from ${from.slice(0, 7)} to ${to.slice(0, 7)}, the head of ${source}: ${n}`,
  );
  if (!(await ctx.confirm(`push ${branch}?`))) throw new Error('aborted; nothing was pushed');
  await ctx.apply([run('git', ['push', '--no-verify', REMOTE, `${to}:refs/heads/${branch}`], { cwd: dir })]);
  return result;
}

/** The result line of a promotion. */
export function renderPromoted(p: Promoted): string {
  const at = p.to.slice(0, 7);
  if (p.outcome === 'unchanged') return `✓ ${p.branch} is at ${p.source} already (${at})`;
  const verb = p.outcome === 'created' ? 'created' : 'moved to';
  return `✓ ${p.branch} ${verb} ${at}, the head of ${p.source} (${p.commits} ${p.commits === 1 ? 'commit' : 'commits'})`;
}
