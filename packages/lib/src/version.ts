// The Plexus version (§ 1.5 PLX) as a repo taking it sees it: one number, tagged
// identically on every versioned repo, plain semver. Cutting a version is the
// upstream's and lives in the unpublished `@plexus-ms/dev`; what is here is
// what tenant and operator verbs need to name a version and ask the forge.
import type { Context } from './context.ts';

/**
 * The repo whose releases are the versions as a repo outside the workspace sees
 * them: it is released last, so a version shows there once it is cut everywhere.
 */
export const COMPENDIUM = 'compendium';

/** The repos stamped with the version tag, in release order; the templates a repo is generated from are in the first. */
export const VERSIONED_REPOS = ['tooling', COMPENDIUM] as const;

/** A Plexus version is plain semver, no `v` prefix (§ 1.5 PLX). */
export const isPlexusVersion = (v: string): boolean => /^\d+\.\d+\.\d+$/.test(v);

/**
 * Numeric comparison of two versions, part by part, for numbers of any length; suffixes ignored, a missing part 0.
 * A part is compared as its leading digits without leading zeros: by their count, then digit by digit.
 */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v
      .split('.')
      .slice(0, 3)
      .map((p) => (/^\d+/.exec(p)?.[0] ?? '').replace(/^0+/, ''));
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const [p, q] = [x[i] ?? '', y[i] ?? ''];
    if (p !== q) return p.length !== q.length ? Math.sign(p.length - q.length) : p > q ? 1 : -1;
  }
  return 0;
}

/** The tool whose pin in a repo's `mise.toml` names the version the repo is on (§ 1.5 PLX). */
export const PLX_PIN = 'npm:@plexus-ms/cli';

/** The plx pin of a `mise.toml`, in either spelling of a mise tool: `"npm:@plexus-ms/cli" = "N"` or `= { version = "N", ... }`. */
export const plxPinOf = (text: string): string | undefined =>
  /^\s*"npm:@plexus-ms\/cli"\s*=\s*(?:\{[^}\n]*?\bversion\s*=\s*)?"([^"]*)"/m.exec(text)?.[1];

/**
 * The forge CLI is what opens a pull request and creates a release; an expired
 * login is found here, before anything is written.
 */
export async function preflightForge(ctx: Context): Promise<void> {
  try {
    await ctx.read('gh', ['auth', 'status']);
  } catch {
    throw new Error('gh is not logged in (gh auth status failed) — run gh auth login first');
  }
}

/** A mistake in the arguments, as opposed to a failed run: exit code 2 in the CLI. */
export class UsageError extends Error {}
