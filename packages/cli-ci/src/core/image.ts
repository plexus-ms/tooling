// The image of one app, found or made for the commit (§ 4 PLX-Delivery): what
// an app's `publish` script runs, in the app's directory, apps/<app> of a
// checkout, after its `build`, in the same job and on the same machine as the
// `e2e` that ran against the same output. The steps:
//
//   1. the hash: the build ID the output holds, which is Turbo's hash of the
//      app's build task (generateBuildId in app-nextjs's next.config.ts); an
//      output without one is refused. No Turbo dry run, no cache restore.
//   2. the names: `<prefix>/<app>:build-<hash>` and `<prefix>/<app>:<commit>`
//      (imageRef of @plexus-ms/lib, PLX-App), the commit the checkout's HEAD.
//   3. the registry: where it holds build-<hash>, that manifest gets the
//      commit's tag, as it is (`docker buildx imagetools create
//      --prefer-index=false`, which copies the manifest and wraps it in no
//      index), and nothing is built.
//   4. the build, where it does not: build.ts, pushing both tags.
//
// An app is a directory under apps/ with a Dockerfile at apps/<app>/Dockerfile,
// as the stack loader of @plexus-ms/lib finds them; `images` makes the image of
// every app of a checkout, so that after it `<prefix>/<app>:<commit>` resolves
// for each, an unchanged one by a tag added to the image its build hash has,
// a changed one by a build, pushed once under build-<hash> and the commit.
//
// Two modes, by what the app's Dockerfile is; an app's `publish` script
// names its mode by how it calls the helper, and `images` takes the first
// where the build left .next/standalone/apps/<app>/.next/BUILD_ID, the second
// otherwise:
//
//   output   (default) an app from app-nextjs, whose Dockerfile copies the
//            directory its build left, .next/standalone; the build ID is read
//            where the Dockerfile starts the app, at
//            .next/standalone/apps/<app>/.next/BUILD_ID. That output runs
//            only on the platform it was built on, so a machine other than
//            Linux x64 is refused before it builds.
//   pruned   (--pruned) an app whose Dockerfile builds the app itself, from a
//            context `turbo prune` makes; the build ID is Next's,
//            .next/BUILD_ID, and the build may run on any machine.
//
// The image's manifest holds one image for linux/amd64, its config and its
// layers, and nothing else: no provenance, no SBOM (build.ts). The registry is
// the one place that says whether an image exists; nothing else is recorded,
// and that the image was tested follows from the order of the job's steps.
import { basename, dirname, join } from 'node:path';
import type { Context } from '@plexus-ms/lib';
import { imageRef, loadStacks, run, UsageError } from '@plexus-ms/lib';
import { build, type ImageContext } from './build.ts';
import { imageDigest } from './registry.ts';

/** The one platform whose build output the image may copy, as Node names it. */
const LINUX_X64 = 'linux-x64';

export interface ImageOptions {
  /** The app's directory, apps/<app> of a checkout. */
  dir: string;
  context: ImageContext;
  /** Where the images live, `<registry>/<owner>`. */
  prefix: string;
  /** The machine, `<platform>-<arch>` as Node names them. */
  machine: string;
  /** The app's server-actions key, a secret of a Dockerfile of its own. */
  encryptionKey?: string;
  /** A user-level npmrc with the token of the tenant's private package registry, a secret of a Dockerfile of its own. */
  npmrc?: string;
  /** The BuildKit service to build through, `tcp://<address>:<port>`; without it the machine's Docker. */
  buildkit?: string;
}

export interface Image {
  app: string;
  /** The image under the commit's tag. */
  image: string;
  /** Whether the image was built here, or found under build-<hash>. */
  built: boolean;
  tags: string[];
  digest?: string;
}

/** Where the build ID is, from an app's directory: Next's own, or the copy the standalone output holds. */
const BUILD_ID = '.next/BUILD_ID';
const standaloneBuildId = (app: string): string => `.next/standalone/apps/${app}/.next/BUILD_ID`;

/** The build ID the output holds, which names the image's build-<hash>. */
async function hashOf(ctx: Context, dir: string, app: string, context: ImageContext): Promise<string> {
  const path = context === 'output' ? standaloneBuildId(app) : BUILD_ID;
  let id = '';
  try {
    id = (await ctx.readFile(join(dir, path))).trim();
  } catch {}
  if (!id)
    throw new Error(
      context === 'output'
        ? `apps/${app}: .next/standalone holds no apps/${app}/.next/BUILD_ID: no build output where the Dockerfile starts the app; run the build first`
        : `apps/${app}: no .next/BUILD_ID: the app's build left no build ID to name the image by; run the build first`,
    );
  return id;
}

/** Whether `dir` is `apps/<app>` of a checkout. */
export const isAppDirectory = (dir: string): boolean => basename(dirname(dir)) === 'apps';

/** What is known of an app's image before anything is made: its names, and whether the registry holds its build-<hash>. */
interface Plan {
  options: ImageOptions;
  app: string;
  hash: string;
  target: string;
  ref: string;
  tags: string[];
  held: boolean;
}

async function plan(ctx: Context, options: ImageOptions, apps: string[]): Promise<Plan> {
  const { dir, context, prefix } = options;
  const app = basename(dir);
  if (!isAppDirectory(dir))
    throw new UsageError(`${dir} is no app's directory: run plx-ci image in apps/<app> of a checkout`);
  // The loader says what an app is, so a Dockerfile elsewhere, as in the old
  // apps/<app>/docker/, makes none.
  if (!apps.includes(app))
    throw new UsageError(`${app} is no app: an app has its Dockerfile at apps/${app}/Dockerfile`);
  const hash = await hashOf(ctx, dir, app, context);
  const commit = (await ctx.read('git', ['rev-parse', 'HEAD'], { cwd: dir })).trim();
  const target = imageRef(prefix, app, `build-${hash}`);
  const ref = imageRef(prefix, app, commit);
  const held = (await imageDigest(ctx, target)) !== undefined;
  return { options, app, hash, target, ref, tags: [`build-${hash}`, commit], held };
}

async function make(ctx: Context, { options, app, hash, target, ref, tags, held }: Plan): Promise<Image> {
  const { dir, context } = options;
  if (held) {
    ctx.say(`image: ${target} is there already, tagging it ${tags[1]}`);
    await ctx.apply([run('docker', ['buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', ref, target])]);
    return { app, image: ref, built: false, tags };
  }
  if (context === 'output' && options.machine !== LINUX_X64)
    throw new Error(
      `apps/${app}: this machine is ${options.machine}, and the build output runs only where it was built; the image is for linux/amd64, so publish it from a build on Linux x64`,
    );
  ctx.say(
    `image: ${target} is missing, building it from ${context === 'output' ? 'the build output' : 'a pruned context'}`,
  );
  const built = await build(ctx, {
    app,
    root: dirname(dirname(dir)),
    hash,
    refs: [target, ref],
    context,
    output: join(dir, '.next', 'standalone'),
    encryptionKey: options.encryptionKey,
    npmrc: options.npmrc,
    buildkit: options.buildkit,
  });
  return { app, image: ref, built: true, tags, ...(built.digest ? { digest: built.digest } : {}) };
}

export async function image(ctx: Context, options: ImageOptions): Promise<Image> {
  const { apps } = await loadStacks(ctx, dirname(dirname(options.dir)));
  return make(ctx, await plan(ctx, options, apps));
}

/**
 * The image of every app of the checkout at `root`, the apps the stack loader
 * finds (asked once), in its order; each is made as `image` makes it, so that
 * after the run `<prefix>/<app>:<commit>` resolves for every app, changed or
 * not. An app's context is `output` where its build left
 * .next/standalone/apps/<app>/.next/BUILD_ID, else `pruned`. Every app is
 * looked at before any is made, so that what is missing, a build ID or the
 * server-actions key a pruned build needs, is found with the app named and
 * before the first image is pushed. A repo with no app does nothing, and says so.
 */
export async function images(
  ctx: Context,
  root: string,
  options: Omit<ImageOptions, 'dir' | 'context'>,
): Promise<Image[]> {
  const { apps } = await loadStacks(ctx, root);
  if (apps.length === 0) ctx.say('image: no app found; an app has its Dockerfile at apps/<app>/Dockerfile');
  const plans: Plan[] = [];
  for (const app of apps) {
    const dir = join(root, 'apps', app);
    const standalone = await ctx.readFile(join(dir, standaloneBuildId(app))).then(
      () => true,
      () => false,
    );
    plans.push(await plan(ctx, { ...options, dir, context: standalone ? 'output' : 'pruned' }, apps));
  }
  if (!options.encryptionKey) {
    const without = plans.filter((p) => p.options.context === 'pruned' && !p.held).map((p) => `apps/${p.app}`);
    if (without.length > 0) throw new UsageError(`${without.join(', ')}: NEXT_SERVER_ACTIONS_ENCRYPTION_KEY is empty`);
  }
  const made: Image[] = [];
  for (const p of plans) made.push(await make(ctx, p));
  return made;
}
