// release: tag `origin/main` with the next version of the repo and create a
// GitHub release of it (§ 7.9 Decisions; § 3 PLX-Delivery). The version of a
// commit is the highest plain semver tag reachable from it (commitVersion.ts);
// no file of the repo holds one.
//
// In order:
//   1. check that `gh` is logged in, before anything else
//   2. fetch `origin` with its tags, which changes the checkout's
//      remote-tracking refs and adds the remote's tags to it, also under
//      --dry-run: the version is only as true as the tags the checkout has
//   3. find the head of `origin/main` and its version (0.0.0 where there is
//      no tag), and refuse where `origin/main` holds no commit since that tag:
//      a release lists the commits since the previous one and would be empty
//   4. compute the next version, a step of that version (`minor` by default;
//      the first release of a repo without tags is 0.1.0 whichever the step),
//      and refuse where its tag exists already
//   5. say what will be done, ask, and push the head of `origin/main` to
//      `refs/tags/<version>` of origin, past the hooks
//   6. create the release with `gh release create <version> --verify-tag`: a
//      normal release (not a draft, no immutability asked for) whose notes
//      list the subjects of the commits since the previous tag, each a code
//      span; where gh fails, the tag stays and the error names the command
//      that finishes the release
//
// It moves no branch and touches no file, wherever the checkout stands and
// however dirty it is: only `origin/main` is read, never the checked-out
// branch, and no tag is made in the checkout, the push naming the commit.
// Deploying is no part of it: the order is release, then promote.

import { codeSpan } from './codeSpan.ts';
import { commitVersion } from './commitVersion.ts';
import type { Context } from './context.ts';
import { DEFAULT_BRANCH } from './declaredEnvironments.ts';
import { run } from './effects.ts';
import { preflightForge } from './version.ts';

/** How far the version moves. */
export const RELEASE_STEPS = ['major', 'minor', 'patch'] as const;
export type ReleaseStep = (typeof RELEASE_STEPS)[number];

/** The first version of a repo without one, whichever the step. */
const FIRST = '0.1.0';
const NONE = '0.0.0';
const REMOTE = 'origin';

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

/** The release notes: the subjects since the previous version, each a code span. */
export const releaseNotes = (previous: string | null, subjects: string[]): string =>
  [
    previous === null ? 'The commits of the first release.' : `The commits since ${previous}.`,
    '',
    ...subjects.map((s) => `- ${codeSpan(s)}`),
  ].join('\n');

/** Release `origin/main` of the checkout at `dir` by `step`. */
export async function release(ctx: Context, dir: string, step: ReleaseStep): Promise<Released> {
  const main = `${REMOTE}/${DEFAULT_BRANCH}`;
  await preflightForge(ctx);
  await ctx.stage(run('git', ['fetch', '--quiet', '--tags', REMOTE], { cwd: dir }));
  const read = (args: string[]) => ctx.read('git', args, { cwd: dir }).then((out) => out.trim());
  const commit = await read(['rev-parse', '-q', '--verify', `refs/remotes/${main}^{commit}`]).catch(() => {
    throw new Error(`${main} not found: push the repo's default branch first`);
  });
  const last = await commitVersion(ctx, dir, main);
  const previous = last === NONE ? null : last;
  const since = previous === null ? commit : `refs/tags/${previous}..${commit}`;
  const commits = Number(await read(['rev-list', '--count', since]));
  if (previous !== null && commits === 0)
    throw new Error(`nothing to release: ${main} is at ${previous} already, with no commit since`);
  const version = nextVersion(last, step);
  const held = await read(['rev-parse', '-q', '--verify', `refs/tags/${version}^{commit}`]).catch(() => null);
  if (held !== null)
    throw new Error(
      `${version} exists already, at ${held.slice(0, 7)}, a commit ${main} does not hold: ${step} would reuse it; move or delete that tag, or take a larger step`,
    );
  const subjects = (await read(['log', '--reverse', '--format=%s', since])).split('\n').filter(Boolean);
  const notes = releaseNotes(previous, subjects);

  ctx.say(
    `tag ${main} (${commit.slice(0, 7)}) as ${version}${previous === null ? ', the first version' : `, ${step} of ${previous}`}: ${commits} ${commits === 1 ? 'commit' : 'commits'}`,
  );
  for (const subject of subjects) ctx.say(`  ${subject}`);
  if (!(await ctx.confirm(`tag ${main} as ${version}, push the tag and create its release?`)))
    throw new Error('aborted; nothing was pushed');
  await ctx.apply([run('git', ['push', '--no-verify', REMOTE, `${commit}:refs/tags/${version}`], { cwd: dir })]);
  const create = run('gh', ['release', 'create', version, '--verify-tag', '--title', version, '--notes', notes], {
    cwd: dir,
  });
  const url = await ctx.effect(create).catch((error: unknown) => {
    throw new Error(
      `the tag ${version} is pushed and its release is not (${error instanceof Error ? error.message : String(error)}): create it with \`gh release create ${version} --verify-tag --title ${version}\` and the notes of the commits since ${previous ?? 'the start'}`,
    );
  });
  return { version, previous, commit, commits, url: url?.trim() || null };
}

/** The result line of a release. */
export function renderReleased(r: Released): string {
  const n = `${r.commits} ${r.commits === 1 ? 'commit' : 'commits'}`;
  return `✓ ${r.version} tagged on ${r.commit.slice(0, 7)} (${n}${r.previous === null ? '' : ` since ${r.previous}`})${r.url === null ? '' : `: ${r.url}`}`;
}
