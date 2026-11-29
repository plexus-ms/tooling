// The Plexus version (§ 1.5 PLX): one number, tagged identically on every versioned repo
// whether or not it changed. This file reads the version's state from the
// upstream umbrella (the `plexus-ms` directory of a workspace) and decides the
// next version; `ship` acts on it. The versioned repos, the version shape and the
// forge's preflight are @plexus-ms/lib's, shared with the repos that take it.
import { join } from 'node:path';
import {
  type Context,
  compareVersions,
  detailOf,
  ExecError,
  isPlexusVersion,
  UsageError,
  VERSIONED_REPOS,
} from '@plexus-ms/lib';

/** The repo whose tag publishes the Plexus-versioned packages; it is released first. */
export const TOOLING = 'tooling';

/**
 * The version is cut in two phases: `tooling` alone, whose release publishes
 * the Plexus-versioned packages, then the compendium once those packages are on
 * npm, because it pins them at the Plexus version and its commit hook installs
 * the pin.
 */
export const PHASES: readonly (readonly string[])[] = [[TOOLING], VERSIONED_REPOS.filter((r) => r !== TOOLING)];

/** The packages published at the Plexus version from `tooling` (§ 1.6 PLX), by their directory there. */
export const VERSIONED_PACKAGES = [
  { name: '@plexus-ms/cli', dir: 'packages/cli' },
  { name: '@plexus-ms/cli-ci', dir: 'packages/cli-ci' },
  { name: '@plexus-ms/cli-template', dir: 'packages/cli-template' },
  { name: '@plexus-ms/lib', dir: 'packages/lib' },
] as const;

/** The umbrella directory holding the versioned repos, relative to the workspace. */
export const UPSTREAM = 'plexus-ms';

export function nextMinor(version: string): string {
  const [major = '0', minor = '0'] = version.split('.');
  return `${major}.${Number(minor) + 1}.0`;
}

/**
 * The newest version tag of a repo across both eras (`v0.21` and `0.22.0`),
 * compared numerically on the v-stripped form: a plain version sort would rank
 * every v-tag above every plain tag. A prerelease tag (`0.100.0-rc.1`, a
 * publishing rehearsal) is not a version and never the latest.
 */
export function latestTag(tags: string[]): string | undefined {
  return tags
    .filter((t) => /^v?\d+(\.\d+){1,2}$/.test(t))
    .sort((a, b) => compareVersions(a.replace(/^v/, ''), b.replace(/^v/, '')))
    .at(-1);
}

export interface VersionedRepo {
  name: string;
  path: string;
  /** The latest tag as git has it; undefined for a repo never tagged. */
  tag?: string;
  /** The same, v-stripped: the Plexus version it names. */
  latest?: string;
  /** `git log --oneline` since the latest tag. */
  pending: string[];
}

export interface Versioned {
  repos: VersionedRepo[];
  /** The highest tag across all repos, v-stripped. */
  last?: string;
  /** True when the repos' latest tags disagree: a run that stopped mid-tag. */
  skew: boolean;
}

/** Fetch every versioned repo and read its tags and pending commits. */
export async function readVersioned(ctx: Context, upstream: string): Promise<Versioned> {
  const repos: VersionedRepo[] = [];
  const all = new Set<string>();
  for (const name of VERSIONED_REPOS) {
    const path = join(upstream, name);
    try {
      await ctx.read('git', ['rev-parse', '--git-dir'], { cwd: path });
    } catch {
      throw new Error(`${path} is not a git repo`);
    }
    try {
      await ctx.read('git', ['fetch', 'origin', '--tags', '--quiet'], { cwd: path });
    } catch {
      throw new Error(`${name}: fetch from origin failed`);
    }
    const tags = (await ctx.read('git', ['tag', '--list', 'v*', '[0-9]*'], { cwd: path })).split('\n').filter(Boolean);
    for (const t of tags) all.add(t.replace(/^v/, ''));
    const tag = latestTag(tags);
    const range = tag ? `${tag}..HEAD` : 'HEAD';
    const pending = (await ctx.read('git', ['log', '--oneline', range], { cwd: path })).split('\n').filter(Boolean);
    repos.push({ name, path, tag, latest: tag?.replace(/^v/, ''), pending });
  }
  const latest = repos.map((r) => r.latest);
  return { repos, last: latestTag([...all]), skew: latest.some((l) => l !== latest[0]) };
}

/** The version's repos in release order, grouped by phase. */
export const phasesOf = (versioned: Versioned): VersionedRepo[][] =>
  PHASES.map((names) => versioned.repos.filter((r) => names.includes(r.name)));

/** Every versioned repo on main, clean, and not behind origin; throws naming the first offender. */
export async function preflightRelease(ctx: Context, versioned: Versioned): Promise<void> {
  for (const { name, path } of versioned.repos) {
    const branch = (await ctx.read('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: path })).trim();
    if (branch !== 'main') throw new Error(`${name} is on '${branch}', a version is cut from main`);
    if ((await ctx.read('git', ['status', '--porcelain'], { cwd: path })).trim() !== '')
      throw new Error(`${name} has uncommitted changes — commit first`);
    const behind = (await ctx.read('git', ['rev-list', '--count', 'main..origin/main'], { cwd: path })).trim();
    if (behind !== '0')
      throw new Error(
        `${name} is ${behind} commit(s) behind origin/main — pull first, or the tag lands on a stale commit`,
      );
  }
}

/**
 * The version a run releases: the explicit one, or the next minor, refusing to
 * derive one while the repos' tags disagree. An explicit version below the
 * latest is refused: the step from the latest is what tells a repo how urgent
 * a version is (need.ts in @plexus-ms/lib). One equal to it finishes a
 * half-tagged version.
 */
export function resolveVersion(versioned: Versioned, explicit: string | undefined): string {
  if (explicit !== undefined && !isPlexusVersion(explicit))
    throw new UsageError(`'${explicit}' is not plain semver (X.Y.Z, no v)`);
  if (explicit && versioned.last && compareVersions(explicit, versioned.last) < 0)
    throw new UsageError(
      `${explicit} is below the latest version, ${versioned.last}: a version is cut above it (or --to ${versioned.last} finishes a half-tagged one)`,
    );
  if (explicit) return explicit;
  if (versioned.skew) {
    const report = versioned.repos.map((r) => `  ${r.name}: ${r.latest ?? 'none'}`).join('\n');
    throw new Error(
      `the versioned repos' latest tags disagree:\n${report}\npass the version explicitly (--to ${versioned.last}) to finish the half-tagged version, or a higher one to start a new one`,
    );
  }
  return versioned.last ? nextMinor(versioned.last) : '0.1.0';
}

/**
 * A version half cut is finished before another is cut. A repo whose latest
 * version tag is missing on origin, or has no GitHub release (a tag that can
 * still move), was left so by a run that stopped, and the version being cut
 * must be that version, named (`--to`): a version derived or named above it
 * would leave the half-cut one with a tag no release locks, and below the
 * latest, so that it could never be finished. Skew between the repos' tags
 * is `resolveVersion`'s, which asks first.
 */
export async function preflightFinished(ctx: Context, versioned: Versioned, next: string): Promise<void> {
  const half: { line: string; version: string }[] = [];
  const unreadable: { line: string; version: string }[] = [];
  for (const repo of versioned.repos) {
    if (!repo.tag || repo.latest === next) continue;
    const onOrigin = await ctx
      .read('git', ['ls-remote', '--exit-code', '--tags', 'origin', `refs/tags/${repo.tag}`], { cwd: repo.path })
      .then(
        () => true,
        (error) => {
          // 2: origin does not have the tag; any other failure is a failure to ask.
          if (error instanceof ExecError && error.code === 2) return false;
          throw error;
        },
      );
    const version = repo.latest ?? next;
    if (!onOrigin) {
      half.push({ line: `${repo.name}: ${version} is half cut: its tag is not on origin`, version });
      continue;
    }
    const released = await releaseOf(ctx, repo);
    if (released === 'missing')
      half.push({ line: `${repo.name}: ${version} is half cut: its tag has no GitHub release`, version });
    else if (released !== 'found')
      unreadable.push({
        line: `${repo.name}: the release of ${version} could not be read: ${released.unreadable}`,
        version,
      });
  }
  const lines = [...half, ...unreadable].map((h) => `  ${h.line}`).join('\n');
  const unfinished = half[0]?.version;
  if (unfinished)
    throw new UsageError(
      `${lines}\n${unfinished} was not finished, and cutting ${next} over it would leave it so: re-run with --to ${unfinished} to finish it`,
    );
  // A release that cannot be read is no evidence that a version was left half cut: nothing is advised but to ask again.
  if (unreadable.length > 0)
    throw new UsageError(`${lines}\nnothing is known of whether ${unreadable[0]?.version} was finished; retry`);
}

/** Whether a repo's latest tag has a GitHub release: found, missing, or unreadable with gh's own words. */
export async function releaseOf(
  ctx: Context,
  repo: VersionedRepo,
): Promise<'found' | 'missing' | { unreadable: string }> {
  try {
    await ctx.read('gh', ['release', 'view', repo.tag ?? ''], { cwd: repo.path });
    return 'found';
  } catch (error) {
    if (!(error instanceof ExecError)) throw error;
    return /release not found/i.test(error.stderr) ? 'missing' : { unreadable: detailOf(error) };
  }
}
