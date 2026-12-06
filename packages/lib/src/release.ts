// release: tag `origin/main` with the next version of the repo and create a
// GitHub release of it (§ 7.9 Decisions; § 3 PLX-Delivery). The version of a
// commit is the highest plain semver tag reachable from it (commitVersion.ts);
// no file of the repo holds one.
//
// In order:
//   1. find the top of the repo the directory is in, and check that `gh` is
//      logged in and can reach the repository (`gh repo view`), before
//      anything is fetched or pushed
//   2. fetch `origin`'s `main` and its tags by explicit refspec, which changes
//      the checkout's remote-tracking ref (and its reflog) and adds the
//      remote's tags, also under --dry-run; a local tag that differs from the
//      remote's is git's refusal, shown as git words it
//   3. find the head of `origin/main` and its version among the tags the
//      remote has (0.0.0 where there is none): a tag made here and not pushed
//      does not count. Where `origin/main` holds no commit since that tag,
//      there is nothing to release, unless the tag sits on the head and GitHub
//      has no release for it (`gh release view`, whose answer "release not
//      found" is the one that counts: any other failure stops the run, with
//      gh's words), as after a `gh` that failed in step 6: the run says that
//      the tag has no release yet, that it exists on the remote and was not
//      made by this run, and that the step is not used, and after the same
//      question creates that release with the notes the first run wrote (the
//      commits since the newest of the other tags) and tags nothing
//   4. compute the next version, a step of that version (`minor` by default;
//      the first release of a repo without tags is 0.1.0 whichever the step),
//      and refuse where its tag exists already
//   5. say what will be done, ask, and push the head of `origin/main` to
//      `refs/tags/<version>` of origin, past the hooks
//   6. create the release with `gh release create <version> --verify-tag
//      --notes-file -`, the notes on standard input whatever their length: a
//      normal release (not a draft, no immutability asked for) whose notes
//      list the subjects of the commits since the previous tag, each a code
//      span, and for the first release only say that it is the first; where
//      gh fails, the tag stays and the error says that the tag is pushed and
//      the release is not, and to run `plx release` again
//
// It moves no branch and touches no file, wherever the checkout stands and
// however dirty it is: only `origin/main` is read, never the checked-out
// branch, and no tag is made in the checkout, the push naming the commit. The
// tag is lightweight and unsigned. Deploying is no part of it: the order is
// release, then promote.
import { topOf } from './apply.ts';
import { codeSpan } from './codeSpan.ts';
import { commitVersion } from './commitVersion.ts';
import type { Context } from './context.ts';
import { DEFAULT_BRANCH } from './declaredEnvironments.ts';
import { run } from './effects.ts';
import { detailOf, ExecError } from './io.ts';
import { fetchRefs, REMOTE, remoteRefs } from './remote.ts';
import { preflightForge } from './version.ts';

/** How far the version moves. */
export const RELEASE_STEPS = ['major', 'minor', 'patch'] as const;
export type ReleaseStep = (typeof RELEASE_STEPS)[number];

/** The first version of a repo without one, whichever the step. */
const FIRST = '0.1.0';
const NONE = '0.0.0';
/** What `gh release view` says, on its standard error, of a tag that has no release (gh's own `release not found`). */
const NOT_FOUND = /release not found/;
/** How many subjects the narration lists before it counts the rest. */
const SHOWN = 20;

/** What a release did, or would do under --dry-run. */
export interface Released {
  version: string;
  /** The version of `origin/main` before: null where there was none. */
  previous: string | null;
  /** The commit tagged. */
  commit: string;
  /** The commits since the previous version. */
  commits: number;
  /** The release's page, as gh printed it: null where none was created. */
  url: string | null;
  /** True where the run only created the release of a tag an earlier run pushed. */
  finished: boolean;
}

/** The version after `version` by `step`, for numbers of any length. */
export function nextVersion(version: string, step: ReleaseStep): string {
  if (version === NONE) return FIRST;
  const [major = 0n, minor = 0n, patch = 0n] = version.split('.').map((p) => BigInt(p));
  switch (step) {
    case 'major':
      return `${major + 1n}.0.0`;
    case 'minor':
      return `${major}.${minor + 1n}.0`;
    case 'patch':
      return `${major}.${minor}.${patch + 1n}`;
  }
}

/** The release notes: the subjects since the previous version, each a code span; the first release lists none. */
export const releaseNotes = (previous: string | null, subjects: string[]): string =>
  [
    previous === null ? 'The first release.' : `The commits since ${previous}.`,
    ...(subjects.length === 0 ? [] : ['', ...subjects.map((s) => `- ${codeSpan(s)}`)]),
  ].join('\n');

/** Release `origin/main` of the checkout at `dir` by `step`. */
export async function release(ctx: Context, dir: string, step: ReleaseStep): Promise<Released> {
  const main = `${REMOTE}/${DEFAULT_BRANCH}`;
  const root = await topOf(ctx, dir);
  await preflightForge(ctx);
  await ctx.read('gh', ['repo', 'view', '--json', 'name'], { cwd: root }).catch((error: unknown) => {
    throw new Error(`gh cannot reach this repository, so nothing was pushed: ${detailOf(error)}`);
  });
  await fetchRefs(ctx, root, [`+refs/heads/${DEFAULT_BRANCH}:refs/remotes/${main}`, 'refs/tags/*:refs/tags/*']);
  const read = (args: string[]) => ctx.read('git', args, { cwd: root }).then((out) => out.trim());
  const commit = await read(['rev-parse', '-q', '--verify', `refs/remotes/${main}^{commit}`]).catch(() => {
    throw new Error(`${main} not found: push the repo's default branch first`);
  });
  const remoteTags = new Set(
    [...(await remoteRefs(ctx, root, ['refs/tags/*'])).keys()].map((t) => t.slice('refs/tags/'.length)),
  );
  const last = await commitVersion(ctx, root, main, remoteTags);
  const previous = last === NONE ? null : last;
  const { commits, subjects } = await since(ctx, root, previous, commit);
  if (previous !== null && commits === 0) {
    const tagged = await read(['rev-parse', `refs/tags/${previous}^{commit}`]);
    const released = await ctx.read('gh', ['release', 'view', previous], { cwd: root }).then(
      () => true,
      (error: unknown) => {
        if (error instanceof ExecError && NOT_FOUND.test(error.stderr)) return false;
        throw new Error(`gh release view ${previous} failed: ${detailOf(error)}; nothing was created`);
      },
    );
    if (tagged !== commit || released)
      throw new Error(`nothing to release: ${main} is at ${previous} already, with no commit since`);
    return finishRelease(ctx, root, previous, commit, new Set([...remoteTags].filter((t) => t !== previous)));
  }
  const version = nextVersion(last, step);
  const held = await read(['rev-parse', '-q', '--verify', `refs/tags/${version}^{commit}`]).catch(() => null);
  if (held !== null)
    throw new Error(
      `${version} exists already, at ${held.slice(0, 7)}: ${step} would reuse it; move or delete that tag, or take a larger step`,
    );
  const notes = releaseNotes(previous, subjects);

  ctx.say(
    `tag ${main} (${commit.slice(0, 7)}) as ${version}${previous === null ? ', the first version' : `, ${step} of ${previous}`}: ${commits} ${commits === 1 ? 'commit' : 'commits'}`,
  );
  listed(ctx, subjects);
  if (!(await ctx.confirm(`tag ${main} as ${version}, push the tag and create its release?`)))
    throw new Error('aborted; nothing was pushed');
  await ctx.apply([run('git', ['push', '--no-verify', REMOTE, `${commit}:refs/tags/${version}`], { cwd: root })]);
  const url = await createRelease(ctx, root, version, notes);
  return { version, previous, commit, commits, url, finished: false };
}

/** The result line of a release. */
export function renderReleased(r: Released): string {
  const n = `${r.commits} ${r.commits === 1 ? 'commit' : 'commits'}`;
  return `✓ ${r.version} ${r.finished ? 'released' : 'tagged'} on ${r.commit.slice(0, 7)} (${n}${r.previous === null ? '' : ` since ${r.previous}`})${r.url === null ? '' : `: ${r.url}`}`;
}

/** The commits of `commit` since the version `previous` (all of them, none listed, where there is none). */
async function since(ctx: Context, root: string, previous: string | null, commit: string) {
  const read = (args: string[]) => ctx.read('git', args, { cwd: root }).then((out) => out.trim());
  const range = previous === null ? commit : `refs/tags/${previous}..${commit}`;
  const commits = Number(await read(['rev-list', '--count', range]));
  const subjects =
    previous === null ? [] : (await read(['log', '--reverse', '--format=%s', range])).split('\n').filter(Boolean);
  return { commits, subjects };
}

/** The first subjects of a release to the narration, and the count of the rest. */
function listed(ctx: Context, subjects: string[]): void {
  for (const subject of subjects.slice(0, SHOWN)) ctx.say(`  ${subject}`);
  if (subjects.length > SHOWN) ctx.say(`  … and ${subjects.length - SHOWN} more`);
}

/** `gh release create` for a tag the remote has; the tag is pushed and the release is not where it fails. */
async function createRelease(ctx: Context, root: string, version: string, notes: string): Promise<string | null> {
  const create = run('gh', ['release', 'create', version, '--verify-tag', '--title', version, '--notes-file', '-'], {
    cwd: root,
    input: notes,
  });
  const url = await ctx.effect(create).catch((error: unknown) => {
    throw new Error(`the tag ${version} is pushed and its release is not (${detailOf(error)}); run plx release again`);
  });
  return url?.trim() || null;
}

/**
 * Create the release of the newest tag, which sits on the head of `origin/main` and has none: the notes are those
 * the run that pushed the tag wrote (the commits since the newest of the other tags), and nothing is tagged.
 */
async function finishRelease(
  ctx: Context,
  root: string,
  version: string,
  commit: string,
  others: ReadonlySet<string>,
): Promise<Released> {
  const last = await commitVersion(ctx, root, `${REMOTE}/${DEFAULT_BRANCH}`, others);
  const previous = last === NONE ? null : last;
  const { commits, subjects } = await since(ctx, root, previous, commit);
  ctx.say(
    `the tag ${version} has no release yet; the tag exists on the remote and was not made by this run, which only creates its release: the step is not used and nothing is tagged`,
  );
  ctx.say(`the release lists the commits since ${previous ?? 'the start'}`);
  listed(ctx, subjects);
  if (!(await ctx.confirm(`create the release of ${version}?`))) throw new Error('aborted; nothing was created');
  const url = await createRelease(ctx, root, version, releaseNotes(previous, subjects));
  return { version, previous, commit, commits, url, finished: true };
}
