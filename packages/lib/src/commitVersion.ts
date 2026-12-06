// The version of a commit of a repo: the highest plain semver tag, X.Y.Z
// without a `v` and without a pre-release, among the tags reachable from the
// commit, and 0.0.0 where there is none. A commit after a tag carries that
// tag's version. Tags of any other form, such as the `<package>@<version>`
// tags of changesets, are ignored; no file of the repo holds a version.
//
// The tags reachable from a commit are what `git tag --merged <commit>` lists,
// so the answer is only as complete as the tags and the history the checkout
// holds. A shallow clone holds neither the history below its cut nor, as a
// forge's checkout makes it, any tag, and would say 0.0.0 for a repo that has
// versions: it is refused, and told to fetch the whole history with its tags.
// A full clone that did not fetch its tags (`git clone --no-tags`) cannot be
// told apart from a repo without versions, and answers from the tags it has:
// 0.0.0 where it has none. Whoever needs the true version fetches the tags.
import type { Context } from './context.ts';
import { compareVersions } from './version.ts';

/** A plain semver version, as a repo's tag names it: no prefix, no pre-release, no leading zero. */
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * The version of `commit` (HEAD by default, else anything git names a commit by) in the checkout at `root`. Given
 * `only`, the names of the tags to count, a tag the checkout has and `only` lacks is ignored: a caller that wants the
 * version as a remote knows it passes the remote's tags, and a tag made here and not pushed does not move it.
 */
export async function commitVersion(
  ctx: Context,
  root: string,
  commit = 'HEAD',
  only?: ReadonlySet<string>,
): Promise<string> {
  const shallow = (await ctx.read('git', ['rev-parse', '--is-shallow-repository'], { cwd: root })).trim();
  if (shallow === 'true')
    throw new Error(
      `${root} is a shallow clone, which cannot see the tags reachable from ${commit}, and so not its version: fetch the whole history with its tags (git fetch --unshallow --tags; actions/checkout with fetch-depth: 0); a full clone without its tags answers 0.0.0, so fetch them too`,
    );
  const tags = (await ctx.read('git', ['tag', '--merged', commit], { cwd: root })).split('\n').map((t) => t.trim());
  return tags
    .filter((tag) => VERSION.test(tag) && (only === undefined || only.has(tag)))
    .reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b), '0.0.0');
}
