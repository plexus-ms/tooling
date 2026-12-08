// preview: what an unreleased version would do to the consumers in the
// maintainers' workspace, before it is cut. Not a repo taking the version: a
// maintainer's test, run by the dry run of `ship` and by nothing else, and
// due to leave `ship` for a canary of its own. Cutting a version needs no
// knowledge of any consumer, and the real run of `ship` has none.
//
// Each consumer found under the workspace by its markers (`findRepos` of
// @plexus-ms/lib) is cloned from its origin at the branch a version lands on
// into a scratch directory and taken through lib's `takeVersion` with the
// sites step `plx update` takes, `renderSites`: at every site, the templates
// of the version the repo is on (its root marker's, fetched from the registry
// with the engine of that version) against the templates of the checkout being
// cut, read from its working tree (`templates/` of tooling in the workspace)
// and copied with the version being cut as the build of plx writes it into
// the templates it packs, rendered by this build's engine and merged, so the
// conflicts show before a tag exists. The run is a dry run: nothing is written
// to the clone but the sweep's workflow ref, and nothing is committed to an origin,
// pushed or opened. The templates are read as the working tree holds them and
// rendered at the version being cut, as a repo that takes it will have them
// (templateVersion.ts of @plexus-ms/lib), and the lockfile refresh is not
// previewed, since no file is written. A repo that cannot be taken (one that
// has not crossed over, a version whose templates cannot be fetched) is
// reported with why. The scratch work goes through `Context.stage`: performed
// although the run is a dry run, since nothing the operator owns changes; the
// copy of the templates is the one scratch write that does not, made in the
// scratch directory by this process. What each consumer came to is folded
// into one summary here.
import { cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Consumer,
  type Context,
  detailOf,
  type FetchVersion,
  findRepos,
  type Outcome,
  overview,
  renderSites,
  run,
  type Summary,
  summarize,
  takeVersion,
  templatesOf,
  versionOn,
  writeVersionFiles,
} from '@plexus-ms/lib';
import { TOOLING, UPSTREAM } from './version.ts';

export interface PreviewOptions {
  /** How another version's templates are fetched; default: from the npm registry. */
  fetch?: FetchVersion;
}

export async function previewConsumers(
  ctx: Context,
  workspace: string,
  version: string,
  options: PreviewOptions = {},
): Promise<Summary> {
  const outcomes: Outcome[] = [];
  const consumers = await findRepos(ctx, await overview(ctx, workspace));
  if (consumers.length === 0) ctx.say(`• no repo generated from the templates found under ${workspace}`);
  const scratch = (await ctx.stage(run('mktemp', ['-d', join(tmpdir(), 'plx-preview.XXXXXX')])))?.trim() ?? '';
  if (scratch === '') throw new Error('mktemp gave no scratch directory for the preview');
  // The checkout's templates, copied once a consumer needs them and given the version being cut, as the build of plx gives the templates it packs.
  const unreleased = { root: join(scratch, 'unreleased') };
  let copied = false;
  const unreleasedTemplates = () => {
    if (!copied) {
      cpSync(join(workspace, UPSTREAM, TOOLING, 'templates'), unreleased.root, { recursive: true });
      writeVersionFiles(unreleased.root, version);
      copied = true;
    }
    return unreleased;
  };
  try {
    for (const consumer of consumers) {
      if (consumer.skipped || !consumer.origin) {
        const reason = consumer.skipped ?? 'no origin remote';
        ctx.say(`⚠ ${consumer.rel}: ${reason} — not previewed`);
        outcomes.push({ repo: consumer.rel, version, kind: 'skipped', reason });
        continue;
      }
      const clone = join(scratch, consumer.rel);
      ctx.say(`→ ${consumer.rel}: clone ${consumer.origin} at ${consumer.branch}`);
      try {
        await ctx.stage(run('git', ['clone', '--quiet', '--branch', consumer.branch, consumer.origin, clone]));
      } catch (error) {
        const why = detailOf(error);
        ctx.say(`  ✗ FAILED — clone${why ? `: ${why}` : ''}`);
        outcomes.push({ repo: consumer.rel, version, kind: 'failed', detail: `clone: ${why}` });
        continue;
      }
      try {
        // Where the repo is: the version its root marker names, in the clone.
        const on = await versionOn(ctx, { ...consumer, path: clone }, 'HEAD');
        const versions = join(scratch, 'versions', consumer.rel);
        const take = {
          version,
          opener: '`plx-dev ship`',
          sites: (ctx: Context, consumer: Consumer, dir: string) =>
            renderSites(ctx, consumer, dir, { from: on.version, to: version }, async () => ({
              // The running version is never the one a repo is on: the version being cut is unreleased.
              old: await templatesOf(ctx, on.version, {
                plxVersion: version,
                scratch: versions,
                ...(options.fetch ? { fetch: options.fetch } : {}),
              }),
              new: unreleasedTemplates(),
            })),
        };
        outcomes.push({
          repo: consumer.rel,
          version,
          kind: 'taken',
          taken: await takeVersion(ctx, consumer, clone, take),
        });
      } catch (error) {
        const why = detailOf(error) || (error as Error).message;
        ctx.say(`  ✗ FAILED — ${consumer.rel}: ${why}`);
        outcomes.push({ repo: consumer.rel, version, kind: 'failed', detail: why });
      }
    }
  } finally {
    await ctx.stage(run('rm', ['-rf', scratch]));
  }
  return summarize(outcomes, ctx.dryRun, version);
}
