// The image of every app of a checkout, found or made for its commit (§ 4
// PLX-Delivery): what the repo's `publish` verb runs at the checkout's root,
// after the build of every app. One way for every app, whatever its toolchain.
// The steps:
//
//   1. the apps: the directories under apps/ with a Dockerfile at
//      apps/<app>/Dockerfile, as the stack loader of @plexus-ms/lib finds
//      them. Each must be a workspace package, apps/<app>/package.json with a
//      name and a `build` script, whose build output git ignores; an app with
//      no such package is refused, named, before where the images live is
//      asked, and before anything is run or made.
//   2. the hashes: Turbo's hash of each app's build task, from one dry run
//      for every app (`turbo run build --dry=json`, one `--filter=<name>` for
//      each app's package and nothing else: neither its dependencies nor its
//      dependents, since Turbo folds the hashes of the tasks a build depends
//      on into its own, and no other package's hash is read; the Turbo on the
//      PATH, the repo's own, asking no remote cache), never from a file the
//      build writes. It is the hash the build ran with, on a miss and on a
//      hit, where two things hold. The dry run sees every variable the
//      build's hash reads (the `env` of its turbo.json, the root's
//      `globalEnv`) as the build saw it, so it runs where the build ran: in
//      the repo's mise environment, which sets PLX_PLATFORM, and outside any
//      Turbo task, whose strict environment drops the variables the task does
//      not name. And git ignores what the build writes, which would otherwise
//      be an input of the hash it is keyed by; nothing here can check that.
//      The key covers the Dockerfile and .dockerignore only while the app's
//      Turbo `inputs` include them, which the default does: an app that
//      narrows its `inputs` keeps its key when they change, and its old image
//      is only tagged.
//   3. the names: `<prefix>/<app>:build-<hash>` and `<prefix>/<app>:<commit>`
//      (imageRef of @plexus-ms/lib, PLX-App), the commit the checkout's HEAD.
//   4. the registry: where it holds build-<hash>, that manifest gets the
//      commit's tag, as it is (`docker buildx imagetools create
//      --prefer-index=false`, which copies the manifest and wraps it in no
//      index), and nothing is built.
//   5. the build, where it does not: build.ts, from apps/<app>/ as the build
//      left it, pushing both tags.
//
// The step assumes that what apps/<app>/ holds is the output of the build
// whose hash the dry run gives, and cannot check it. Where that does not
// hold, the image is pushed under the hash all the same, and nothing says so:
// where a source changed after the build, the hash is the new source's and
// the output the old one's; where the dry run lacks a variable the build's
// hash read, PLX_PLATFORM outside the mise environment, the hash is not the
// build's. The repo's `publish` task is the call that makes it hold: in the
// repo's mise environment Turbo's `publish` run builds every app, or replays
// the build of its hash, and the step runs right after it, outside Turbo.
// Turbo cannot be asked whether a build of the hash ran: in a job whose
// trusted remote cache answers, the builds write no local cache, so the dry
// run finds none of them.
//
// Every app is planned, its hash and its names found and the registry asked,
// before the first image is made, so that what is missing is found with the
// app named and before anything is pushed; after the run
// `<prefix>/<app>:<commit>` resolves for every app, changed or not. A build
// copies output made on this machine, which may run only where it was made,
// so a machine other than Linux x64 is refused, naming the apps it would
// build, before anything is made; a run that only tags runs anywhere. The
// apps are made one after the other: where one fails, the images of the apps
// before it stay pushed, and those after it are not made. A repo with no app
// does nothing, needs no registry named, and says so. The image's manifest
// holds one image for linux/amd64, its config and its layers, and nothing
// else: no provenance, no SBOM (build.ts). The registry is the one place that
// says whether an image exists; nothing else is recorded, and that the image
// was tested follows from the order of the job's steps.
import { join } from 'node:path';
import type { Context } from '@plexus-ms/lib';
import { imageRef, loadStacks, run, UsageError } from '@plexus-ms/lib';
import { build } from './build.ts';
import { imageDigest } from './registry.ts';

/** The one platform whose build output an image may copy, as Node names it. */
const LINUX_X64 = 'linux-x64';

export interface ImageOptions {
  /** Where the images live, `<registry>/<owner>`: asked only where there is an app, so a repo without one needs none. */
  prefix: () => string;
  /** The machine, `<platform>-<arch>` as Node names them. */
  machine: string;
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

/**
 * The name of an app's package, apps/<app>/package.json, what Turbo calls it; an app that is no workspace package
 * with a name and a `build` script is refused.
 */
async function packageOf(ctx: Context, root: string, app: string): Promise<string> {
  const refused = (why: string) =>
    new UsageError(
      `apps/${app}: ${why}; an app is a workspace package, apps/${app}/package.json with a name and a build script, which the image's key is the hash of`,
    );
  let text: string;
  try {
    text = await ctx.readFile(join(root, 'apps', app, 'package.json'));
  } catch {
    throw refused('there is no package.json');
  }
  let pkg: { name?: unknown; scripts?: { build?: unknown } };
  try {
    pkg = JSON.parse(text);
  } catch {
    throw refused('its package.json is no JSON');
  }
  if (typeof pkg.name !== 'string' || !pkg.name) throw refused('its package.json has no name');
  if (typeof pkg.scripts?.build !== 'string' || !pkg.scripts.build)
    throw refused('its package.json has no build script');
  return pkg.name;
}

/** Turbo's hash of each package's build, by the package's name, from one dry run that asks no remote cache. */
async function buildHashes(ctx: Context, root: string, packages: string[]): Promise<Map<string, string>> {
  const filters = packages.map((name) => `--filter=${name}`);
  const env = {
    ...process.env,
    TURBO_API: '',
    TURBO_TEAM: '',
    TURBO_TEAMID: '',
    TURBO_TOKEN: '',
    TURBO_CACHE: 'local:r',
  };
  const plan = JSON.parse(await ctx.read('turbo', ['run', 'build', '--dry=json', ...filters], { cwd: root, env })) as {
    tasks?: { task?: string; package?: string; hash?: string }[];
  };
  const hashes = new Map<string, string>();
  for (const task of plan.tasks ?? [])
    if (task.task === 'build' && task.package && task.hash) hashes.set(task.package, task.hash);
  return hashes;
}

/** What is known of an app's image before anything is made: its names, and whether the registry holds its build-<hash>. */
interface Plan {
  app: string;
  target: string;
  ref: string;
  tags: string[];
  held: boolean;
}

async function make(ctx: Context, root: string, options: ImageOptions, plan: Plan): Promise<Image> {
  const { app, target, ref, tags, held } = plan;
  if (held) {
    ctx.say(`image: ${target} is there already, tagging it ${tags[1]}`);
    await ctx.apply([run('docker', ['buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', ref, target])]);
    return { app, image: ref, built: false, tags };
  }
  ctx.say(`image: ${target} is missing, building it from apps/${app}`);
  const built = await build(ctx, { app, root, refs: [target, ref], buildkit: options.buildkit });
  return { app, image: ref, built: true, tags, ...(built.digest ? { digest: built.digest } : {}) };
}

/**
 * The image of every app of the checkout at `root`, in the order the stack loader finds them, so that after the run
 * `<prefix>/<app>:<commit>` resolves for every app, changed or not.
 */
export async function images(ctx: Context, root: string, options: ImageOptions): Promise<Image[]> {
  const { apps } = await loadStacks(ctx, root);
  if (apps.length === 0) {
    ctx.say('image: no app found; an app has its Dockerfile at apps/<app>/Dockerfile');
    return [];
  }
  const packages = new Map<string, string>();
  for (const app of apps) packages.set(app, await packageOf(ctx, root, app));
  const prefix = options.prefix();
  const hashes = await buildHashes(ctx, root, [...packages.values()]);
  const commit = (await ctx.read('git', ['rev-parse', 'HEAD'], { cwd: root })).trim();
  const plans: Plan[] = [];
  for (const app of apps) {
    const hash = hashes.get(packages.get(app) ?? '');
    if (!hash) throw new Error(`apps/${app}: Turbo's dry run gave no hash of the build of ${packages.get(app)}`);
    const target = imageRef(prefix, app, `build-${hash}`);
    const held = (await imageDigest(ctx, target)) !== undefined;
    plans.push({ app, target, ref: imageRef(prefix, app, commit), tags: [`build-${hash}`, commit], held });
  }
  const builds = plans.filter((p) => !p.held).map((p) => `apps/${p.app}`);
  if (builds.length > 0 && options.machine !== LINUX_X64)
    throw new Error(
      `${builds.join(', ')}: this machine is ${options.machine}, and a build output runs only where it was built; the images are for linux/amd64, so publish them from a build on Linux x64`,
    );
  const made: Image[] = [];
  for (const plan of plans) made.push(await make(ctx, root, options, plan));
  return made;
}
