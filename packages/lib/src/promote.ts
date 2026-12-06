// promote: move `env/<name>` on the remote to where its declared source is
// (§ 6.8 Decisions; § 3 PLX-Delivery). The environments, their branches and
// their sources are the declaration's (declaredEnvironments.ts); nothing here
// spells a branch or knows a name.
//
// In order:
//   1. find the top of the repo the directory is in, read the declaration of
//      its root marker, and refuse one that is invalid or empty, and a name it
//      does not declare
//   2. ask the remote which of the source and `env/<name>` it has, and refuse
//      where the source is not there: `main` must be pushed, and an
//      `env/<other>` source must be promoted first
//   3. fetch exactly those refs, by explicit refspec, into the checkout's
//      remote-tracking refs (and their reflogs), also under --dry-run: a
//      clone that fetches `main` alone, as a forge's checkout does, gives the
//      same answers as a full one
//   4. compare the two heads: stop, pushing nothing, where `env/<name>` is at
//      the source's head; refuse where it holds a commit the source does not
//      (no fast-forward); and in a shallow clone, where the history it holds
//      cannot tell that, say so and name the remedy
//   5. say what will be pushed, ask, and push that commit to
//      `refs/heads/env/<name>` of origin, with no force and past the hooks
//
// The checkout's files, index, branches and checked-out branch are neither
// read nor changed, whichever branch it stands on and however dirty it is,
// and `origin/HEAD` is left alone; only its root marker is read, as it is on
// disk, while the source is read from the remote. The commit to push is named
// by its hash, so no local branch is made. The remote's own refusal of a push
// that is no fast-forward stands behind step 4, should the branch have moved
// in between. An `env/<name>` branch takes no commit of its own and has no
// override (§ 6.3 Decisions): nothing here forces anything.
import { topOf } from './apply.ts';
import type { Context } from './context.ts';
import { declarationRefusal, readDeclaredEnvironments } from './declaredEnvironments.ts';
import { run } from './effects.ts';
import { fetchRefs, REMOTE, remoteRefs } from './remote.ts';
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
  /** The commits the move adds to the branch, as far as the checkout's history goes. */
  commits: number;
  outcome: 'created' | 'fast-forwarded' | 'unchanged';
}

const head = (branch: string) => `refs/heads/${branch}`;
const tracking = (branch: string) => `refs/remotes/${REMOTE}/${branch}`;

/** Move `env/<name>` of the repo that `dir` is in on the remote to the head of its source. */
export async function promote(ctx: Context, dir: string, name: string): Promise<Promoted> {
  const root = await topOf(ctx, dir);
  const declared = await readDeclaredEnvironments(ctx, root);
  const refusal = declarationRefusal(declared);
  if (refusal) throw new Error(refusal);
  const environment = declared.environments.find((e) => e.name === name);
  if (!environment)
    throw new UsageError(
      `${name} is no declared environment; the repo declares ${declared.environments.map((e) => e.name).join(', ')}`,
    );
  const { branch, source } = environment;

  const there = await remoteRefs(ctx, root, [head(source), head(branch)]);
  if (!there.has(head(source)))
    throw new Error(
      environment.promotesFrom === source
        ? `${source} is not on the remote: push the repo's default branch first`
        : `${source}, the source of ${branch}, is not on the remote yet; promote ${environment.promotesFrom} first`,
    );
  const branches = [source, ...(there.has(head(branch)) ? [branch] : [])];
  await fetchRefs(
    ctx,
    root,
    branches.map((b) => `+${head(b)}:${tracking(b)}`),
  );
  const read = (args: string[]) => ctx.read('git', args, { cwd: root }).then((out) => out.trim());
  const to = await read(['rev-parse', `${tracking(source)}^{commit}`]);
  const from = there.has(head(branch)) ? await read(['rev-parse', `${tracking(branch)}^{commit}`]) : null;
  const count = async (range: string) => Number(await read(['rev-list', '--count', range]));
  if (from === to) return { environment: name, branch, source, from, to, commits: 0, outcome: 'unchanged' };
  if (from !== null && (await count(`${to}..${from}`)) > 0) {
    if ((await read(['rev-parse', '--is-shallow-repository'])) === 'true')
      throw new Error(
        `this is a shallow clone and cannot tell whether moving ${branch} to ${source} is a fast-forward: its history does not connect them; fetch the history (git fetch --unshallow ${REMOTE}) and run it again`,
      );
    throw new Error(
      `${branch} is not an ancestor of ${source} on the remote, so moving it is no fast-forward: it holds commits ${source} does not; an \`env/\` branch only ever fast-forwards, so look at them with git before anything else`,
    );
  }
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
  const mark = ctx.dryRun ? 'dry run, nothing will be pushed: ' : '';
  ctx.say(
    from === null
      ? `${mark}create ${branch} on ${REMOTE} at ${to.slice(0, 7)}, the head of ${source}: ${n}`
      : `${mark}move ${branch} on ${REMOTE} from ${from.slice(0, 7)} to ${to.slice(0, 7)}, the head of ${source}: ${n}`,
  );
  if (!(await ctx.confirm(`push ${branch}?`))) throw new Error('aborted; nothing was pushed');
  await ctx.apply([run('git', ['push', '--no-verify', REMOTE, `${to}:${head(branch)}`], { cwd: root })]);
  return result;
}

/**
 * The result line of a promotion. A dry run says first that nothing was pushed, and words what the push would have
 * done in the conditional, as `plx deploy` says `would deploy`.
 */
export function renderPromoted(p: Promoted, dryRun = false): string {
  const at = p.to.slice(0, 7);
  if (p.outcome === 'unchanged') return `✓ ${p.branch} is at ${p.source} already (${at})`;
  const n = `${p.commits} ${p.commits === 1 ? 'commit' : 'commits'}`;
  const created = p.outcome === 'created';
  if (dryRun)
    return `✓ dry run, nothing pushed: ${p.branch} would be ${created ? 'created at' : 'moved to'} ${at}, the head of ${p.source} (${n})`;
  return `✓ ${p.branch} ${created ? 'created' : 'moved to'} ${at}, the head of ${p.source} (${n})`;
}
