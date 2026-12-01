// Publish one app's image under its commit in the forge's registry, the one
// production pulls from (§ 4 PLX-Delivery). Where the registry holds
// `build-<hash>` already, the image built for the same content by an earlier
// run, a promotion's among them, gets the commit's tag and nothing is built
// (crane, logged in to the registry by the job). Where it lacks it, the image
// is built and pushed under both tags (build.ts says how). The registry is
// the one place that says whether an image exists; publish records nothing
// else, and that the image was tested is the order of the jobs: a run's
// publish of an app follows that run's test and e2e jobs.
import type { Context } from '@plexus-ms/lib';
import { run } from '@plexus-ms/lib';
import { build } from './build.ts';
import type { ImageContext } from './plan.ts';
import { craneDigest, imageName } from './registry.ts';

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

export async function publish(ctx: Context, options: PublishOptions): Promise<Published> {
  const { app, hash, sha } = options;
  const image = imageName(options.prefix, app);
  const target = `${image}:build-${hash}`;
  if ((await craneDigest(ctx, target)) !== undefined) {
    ctx.say(`publish: ${target} is there already, tagging it ${sha}`);
    await ctx.apply([run('crane', ['tag', target, sha])]);
    return { app, image, built: false, tags: [`build-${hash}`, sha] };
  }
  const { context } = options;
  ctx.say(
    `publish: ${target} is missing, building it from ${context === 'output' ? 'the build output' : 'a pruned context'}`,
  );
  const built = await build(ctx, { ...options, image });
  return { app, image, built: true, tags: built.tags, ...(built.digest ? { digest: built.digest } : {}) };
}
