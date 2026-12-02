// Publish one app's image under its commit in the forge's registry, the one
// production pulls from (§ 4 PLX-Delivery), in a job of its own after the
// run's e2e jobs. Where the registry holds `build-<hash>` already, the image
// built for the same content by an earlier run, a promotion's among them,
// gets the commit's tag and nothing is built (crane, logged in to the
// registry by the job). Where it lacks it, the image is built and pushed
// under both tags (build.ts says how). An app from app-nextjs is built from
// its output, restored by the repo's own verb, `mise run build <app>`, which
// the job runs against the trusted cache, where the app's e2e job left it;
// the directory is removed first, so that the image holds the restore and
// nothing a server or an earlier build wrote there. A miss builds the app,
// with the app's key, as the e2e job did. The output must hold
// apps/<app>/.next/BUILD_ID, the build's hash (generateBuildId in the
// template's next.config.ts), equal to the hash the image is tagged with: an
// output of another hash, or none where the Dockerfile's WORKDIR looks, is
// refused. The registry is the one place that says whether an image exists;
// publish records nothing else, and that the image was tested is the order of
// the jobs: a run's publish of an app follows that run's test and e2e jobs.
import { join } from 'node:path';
import type { Context } from '@plexus-ms/lib';
import { imageRef, run, UsageError } from '@plexus-ms/lib';
import { build, type ImageContext } from './build.ts';
import { craneDigest } from './registry.ts';

export interface PublishOptions {
  app: string;
  /** Turbo's hash of the app's build task. */
  hash: string;
  /** The commit, the tag a deploy takes. */
  sha: string;
  /** Where the published images live, `ghcr.io/<owner>`; lower-cased, as registries want. */
  prefix: string;
  /** The checkout. */
  dir: string;
  /** What the image is made from, as the plan says (plan.ts's imageContextOf). */
  context: ImageContext;
  /** The app's server-actions key, which a build needs and a tag does not. */
  encryptionKey: string;
  /** A user-level npmrc with the token of the tenant's private package registry. */
  npmrc?: string;
  /** The BuildKit service to build through, `tcp://<address>:<port>`; without it the runner's Docker. */
  buildkit?: string;
}

export interface Published {
  app: string;
  image: string;
  /** Whether the image was built here, or found under build-<hash>. */
  built: boolean;
  tags: string[];
  digest?: string;
}

/** The output directory of an app from app-nextjs: the build context of its image. */
const outputOf = (dir: string, app: string): string => join(dir, 'apps', app, '.next', 'standalone');

/** The output restored by the repo's verb into a clean directory, refused unless it is the build of `hash`. */
async function restoreOutput(ctx: Context, options: PublishOptions): Promise<string> {
  const { app, dir, hash } = options;
  const output = outputOf(dir, app);
  await ctx.apply([
    run('rm', ['-rf', output]),
    run('mise', ['run', 'build', app], {
      cwd: dir,
      env: { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: options.encryptionKey },
    }),
  ]);
  if (!ctx.dryRun) {
    const where = `apps/${app}/.next/standalone`;
    let id: string;
    try {
      id = (await ctx.readFile(join(output, 'apps', app, '.next', 'BUILD_ID'))).trim();
    } catch {
      throw new Error(
        `${where} holds no apps/${app}/.next/BUILD_ID: the build left no app at the place the Dockerfile starts it`,
      );
    }
    if (id !== hash)
      throw new Error(
        `${where} holds the build ${id}, not ${hash}: the plan and the build saw different inputs (another Turbo, or another PLX_PLATFORM)`,
      );
  }
  return output;
}

export async function publish(ctx: Context, options: PublishOptions): Promise<Published> {
  const { app, hash, sha } = options;
  const target = imageRef(options.prefix, app, `build-${hash}`);
  const image = target.slice(0, target.lastIndexOf(':'));
  if ((await craneDigest(ctx, target)) !== undefined) {
    ctx.say(`publish: ${target} is there already, tagging it ${sha}`);
    await ctx.apply([run('crane', ['tag', target, sha])]);
    return { app, image, built: false, tags: [`build-${hash}`, sha] };
  }
  if (!options.encryptionKey) throw new UsageError('NEXT_SERVER_ACTIONS_ENCRYPTION_KEY is empty');
  const { context } = options;
  ctx.say(
    `publish: ${target} is missing, building it from ${context === 'output' ? 'the build output' : 'a pruned context'}`,
  );
  const output = context === 'output' ? await restoreOutput(ctx, options) : '';
  const built = await build(ctx, {
    ...options,
    root: options.dir,
    refs: [target, imageRef(options.prefix, app, sha)],
    output,
  });
  return { app, image, built: true, tags: [`build-${hash}`, sha], ...(built.digest ? { digest: built.digest } : {}) };
}
