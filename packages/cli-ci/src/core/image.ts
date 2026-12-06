// The image of every app of a checkout, found or made for its commit (§ 4
// PLX-Delivery): what the repo's `publish` verb runs at the checkout's root,
// after the build of every app. One way for every app, whatever its toolchain,
// and the same on every branch: nothing here reads a branch's name. The steps:
//
//   1. the apps: the directories under apps/ with a Dockerfile at
//      apps/<app>/Dockerfile, as the stack loader of @plexus-ms/lib finds
//      them. Each must be a workspace package, apps/<app>/package.json with a
//      name and a `build` script, whose build output git ignores; an app with
//      no such package is refused, named, before where the images live is
//      asked, and before anything is run or made.
//   2. the commit and its version: the checkout's HEAD, and the version of it
//      by commitVersion of @plexus-ms/lib, the highest X.Y.Z tag reachable
//      from it or 0.0.0, which refuses a shallow clone.
//   3. the hashes: Turbo's hash of each app's build task, from one dry run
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
//      is only tagged. Neither the commit nor the version is an input of any
//      build, so a new commit or a new tag moves no hash.
//   4. the names (imageRef of @plexus-ms/lib, PLX-App): an image is keyed by
//      build hash and version, `<prefix>/<app>:build-<hash>-<version>`; the
//      image first made from a build output also stands under the build hash
//      alone, `<prefix>/<app>:build-<hash>`; and the commit's image is
//      `<prefix>/<app>:<commit>`. A tag is at most 128 characters of
//      [A-Za-z0-9_.-]: the hash is 16 hexadecimal digits and a version three
//      numbers, so the key always is one.
//   5. the lookup, at most two calls to the registry for each app: where it
//      holds build-<hash>-<version>, that image only gets the commit's tag, as
//      it is (`docker buildx imagetools create --prefer-index=false`, which
//      copies the manifest and wraps it in no index). Where it does not, the
//      config of build-<hash> is read: where that image carries the build
//      hash as its label PLEXUS_TURBO_BUILD_HASH, the image of the version is
//      made from it (`crane mutate`, which uploads a new config and manifest
//      and neither downloads nor uploads a layer), with the version set, and
//      gets the commit's tag; it keeps the commit and the hash it was first
//      made with. Otherwise, where there is no build-<hash> or it is an image
//      an earlier image step made without the values, the app is built.
//   6. the build: build.ts, from apps/<app>/ as the build left it, pushed under
//      build-<hash>; crane then makes the image of the version from it with
//      all three values, which the image under build-<hash> and the commit's
//      tag then name. The build itself is given none of the three, so the
//      content of an image depends on the build output alone.
//
// Every image the step makes carries three variables in its environment and
// three labels: PLEXUS_BUILD_COMMIT_HASH and PLEXUS_TURBO_BUILD_HASH, the
// commit and the hash of the build output the image was first made from, as
// variables and as labels of the same names; and PLEXUS_SEMANTIC_VERSION, the
// version, with the label org.opencontainers.image.version. A container knows
// only what its image holds.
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
// `<prefix>/<app>:<commit>` resolves for every app, changed or not, to the
// image of the commit's version. A build copies output made on this machine,
// which may run only where it was made, so a machine other than Linux x64 is
// refused, naming the apps it would build, before anything is made; a run
// that only tags, or makes an image of a version, runs anywhere. crane, which
// the repo's mise.toml pins, is asked for before anything is made where an
// image is to be built or made. The apps are made one after the other: where
// one fails, the images of the apps before it stay pushed, and those after it
// are not made; a build pushed under build-<hash> whose image of the version
// was not made carries none of the values, and is built again by the next
// run. A run stopped after the image of the version was made and before
// build-<hash> was moved onto it costs one build: the same version is then
// only tagged, but the next new version builds again, as build-<hash> carries
// no values, although the image of the version holds the same content. A repo with no app does nothing, needs no registry named, and says so.
// The image's manifest holds one image for linux/amd64, its config and its
// layers, and nothing else: no provenance, no SBOM (build.ts). The registry
// is the one place that says whether an image exists; nothing else is
// recorded, and that the image was tested follows from the order of the
// job's steps.
import { join } from 'node:path';
import type { Context, Step } from '@plexus-ms/lib';
import { commitVersion, imageRef, loadStacks, run, UsageError } from '@plexus-ms/lib';
import { build } from './build.ts';
import { imageConfig, imageDigest } from './registry.ts';

/** The one platform whose build output an image may copy, as Node names it. */
const LINUX_X64 = 'linux-x64';

/** The commit an image was first made at: a variable, and a label of the same name. */
const COMMIT = 'PLEXUS_BUILD_COMMIT_HASH';
/** The hash of the build output an image was first made from: a variable, and a label of the same name. */
const HASH = 'PLEXUS_TURBO_BUILD_HASH';
/** The version of an image: a variable, beside the label of OCI's. */
const VERSION = 'PLEXUS_SEMANTIC_VERSION';
const VERSION_LABEL = 'org.opencontainers.image.version';

export interface ImageOptions {
  /** Where the images live, `<registry>/<owner>`: asked only where there is an app, so a repo without one needs none. */
  prefix: () => string;
  /** The machine, `<platform>-<arch>` as Node names them. */
  machine: string;
  /** The BuildKit service to build through, `tcp://<address>:<port>`; without it the machine's Docker. */
  buildkit?: string;
}

/** How an app's image came to be: built here, made from the build hash's image of another version, or found. */
export type Made = 'built' | 'derived' | 'tagged';

export interface Image {
  app: string;
  /** The image under the commit's tag. */
  image: string;
  made: Made;
  /** The commit's version, which the image carries. */
  version: string;
  /** The tags the step gave the image. */
  tags: string[];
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

/** What is known of an app's image before anything is made: its names, and how it is to be made. */
interface Plan {
  app: string;
  made: Made;
  /** Why it is to be built, where it is. */
  why?: string;
  hash: string;
  /** build-<hash>, build-<hash>-<version> and the commit's, each under the prefix. */
  alone: string;
  versioned: string;
  ref: string;
}

/** The image `from` names, under each of `refs` too, its manifest as it is. */
const tag = (from: string, ...refs: string[]): Step =>
  run('docker', ['buildx', 'imagetools', 'create', '--prefer-index=false', ...refs.flatMap((r) => ['--tag', r]), from]);

/** A new image of `base`'s layers under `target`, its config `base`'s with `env` and `labels` set. */
const mutate = (base: string, target: string, env: [string, string][], labels: [string, string][]): Step =>
  run('crane', [
    'mutate',
    base,
    ...env.flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    ...labels.flatMap(([k, v]) => ['--label', `${k}=${v}`]),
    '--tag',
    target,
  ]);

async function make(
  ctx: Context,
  root: string,
  options: ImageOptions,
  plan: Plan,
  commit: string,
  version: string,
): Promise<Image> {
  const { app, made, hash, alone, versioned, ref } = plan;
  const tags = (...names: string[]) => names.map((name) => name.slice(name.lastIndexOf(':') + 1));
  if (made === 'tagged') {
    ctx.say(`image: ${versioned} is there already, tagging it ${commit}`);
    await ctx.apply([tag(versioned, ref)]);
    return { app, image: ref, made, version, tags: tags(versioned, ref) };
  }
  if (made === 'derived') {
    ctx.say(`image: ${versioned} is missing, making it from ${alone}, the image of the build hash`);
    await ctx.apply([mutate(alone, versioned, [[VERSION, version]], [[VERSION_LABEL, version]]), tag(versioned, ref)]);
    return { app, image: ref, made, version, tags: tags(versioned, ref) };
  }
  ctx.say(`image: ${plan.why}, building it from apps/${app}`);
  await build(ctx, { app, root, refs: [alone], buildkit: options.buildkit });
  const values: [string, string][] = [
    [COMMIT, commit],
    [HASH, hash],
  ];
  await ctx.apply([
    mutate(alone, versioned, [...values, [VERSION, version]], [...values, [VERSION_LABEL, version]]),
    tag(versioned, alone, ref),
  ]);
  return { app, image: ref, made, version, tags: tags(alone, versioned, ref) };
}

/**
 * The image of every app of the checkout at `root`, in the order the stack loader finds them, so that after the run
 * `<prefix>/<app>:<commit>` resolves for every app, changed or not, to the image of the commit's version.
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
  const commit = (await ctx.read('git', ['rev-parse', 'HEAD'], { cwd: root })).trim();
  const version = await commitVersion(ctx, root, commit);
  const hashes = await buildHashes(ctx, root, [...packages.values()]);
  const plans: Plan[] = [];
  for (const app of apps) {
    const hash = hashes.get(packages.get(app) ?? '');
    if (!hash) throw new Error(`apps/${app}: Turbo's dry run gave no hash of the build of ${packages.get(app)}`);
    const alone = imageRef(prefix, app, `build-${hash}`);
    const versioned = imageRef(prefix, app, `build-${hash}-${version}`);
    const names = { app, hash, alone, versioned, ref: imageRef(prefix, app, commit) };
    if ((await imageDigest(ctx, versioned)) !== undefined) {
      plans.push({ ...names, made: 'tagged' });
      continue;
    }
    const config = await imageConfig(ctx, alone);
    if (config?.Labels?.[HASH] === hash && config.Labels[COMMIT]) plans.push({ ...names, made: 'derived' });
    else {
      const why = config ? `${alone} carries no ${HASH}` : `${alone} is missing`;
      plans.push({ ...names, made: 'built', why });
    }
  }
  const builds = plans.filter((p) => p.made === 'built').map((p) => `apps/${p.app}`);
  if (builds.length > 0 && options.machine !== LINUX_X64)
    throw new Error(
      `${builds.join(', ')}: this machine is ${options.machine}, and a build output runs only where it was built; the images are for linux/amd64, so publish them from a build on Linux x64`,
    );
  if (plans.some((p) => p.made !== 'tagged'))
    await ctx.read('crane', ['version']).catch((error) => {
      const why =
        'crane could not run, which makes the image of a version in the registry; the repo’s mise.toml pins it';
      if (!ctx.dryRun) throw new Error(why, { cause: error });
      ctx.say(`[dry-run] ${why}`);
    });
  const made: Image[] = [];
  for (const plan of plans) made.push(await make(ctx, root, options, plan, commit, version));
  return made;
}
