// Build one app's image and push it (§ 4 PLX-Delivery), for an image the
// forge's registry lacks. An app's image is made in one of two ways, by what
// its Dockerfile is:
//
//   output   an app from app-nextjs: its Dockerfile only copies the one
//            directory its build leaves (apps/<app>/.next/standalone), and
//            that directory, as the caller hands it over, is the build
//            context; the Dockerfile is apps/<app>/Dockerfile of the
//            checkout. Nothing is built or restored here.
//   pruned   an app with a Dockerfile of its own builds itself in it, from
//            `turbo prune <app's package> --docker` (the Turbo the lockfile
//            has) into a temporary directory: `json/` with the package
//            manifests alone, `full/` with the app and the workspace packages
//            it uses, whole, and the lockfile reduced to them beside the two.
//            The build context is `full/`, with the lockfile and the repo's
//            root .dockerignore copied in and an empty packages/ made where
//            the app uses none; the Dockerfile is apps/<app>/Dockerfile in it,
//            given BUILD_HASH, the app's key as a BuildKit secret and,
//            where the job has one, the npmrc of the tenant's private
//            packages. `json/` goes unused. The directory is removed after.
//
// Either way the image is built for linux/amd64 and pushed under the two
// references the caller names, build-<hash> and the commit, with no layer
// cache, SOURCE_DATE_EPOCH fixing the times BuildKit sets, and no provenance
// or SBOM, so that the manifest is the image and nothing else: one OCI image
// manifest for linux/amd64, its config and its layers. No rewrite-timestamp:
// the runner's Docker of the forge refuses it beside the unpack of its image
// store, and an image is built once per hash, so no two builds of it are
// compared. BuildKit's log is the job's, at every verbosity. Where the build
// runs is told apart by BUILDKIT_HOST alone, which knows no strategy: a slot
// of a runner host is handed the address of the host's BuildKit service there
// (actions_runners, from the port the service listens on), and the build goes
// through a buildx builder of the remote driver to it, plexus-buildkit, made
// where the machine has none of the name yet; without it, as on the forge's
// runners, the machine's own Docker builds (the default builder). The push
// uses the login of Docker's config (DOCKER_CONFIG, else ~/.docker), which
// BuildKit is handed through the build's session.
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context, Step } from '@plexus-ms/lib';
import { run, UsageError } from '@plexus-ms/lib';
import { parseAllDocuments } from 'yaml';

/** The buildx builder of the remote driver that reaches it. */
export const BUILDER = 'plexus-buildkit';

/** What an app's image is made from: the directory its build leaves, or a pruned context its own Dockerfile builds in. */
export type ImageContext = 'output' | 'pruned';

export interface BuildOptions {
  app: string;
  /** The checkout's root. */
  root: string;
  /** Turbo's hash of the app's build task; a Dockerfile of the app's own is given it as BUILD_HASH. */
  hash: string;
  /** The references the image is pushed under: build-<hash> and the commit's. */
  refs: string[];
  /** What the image is made from. */
  context: ImageContext;
  /** The build output, the build context of `output`. */
  output: string;
  /** The app's server-actions key: a secret of a Dockerfile of its own. */
  encryptionKey?: string;
  /** A user-level npmrc with the token of the tenant's private package registry, a secret of a Dockerfile of its own. */
  npmrc?: string;
  /** The BuildKit service to build through, `tcp://<address>:<port>` (BUILDKIT_HOST); without it the machine's Docker. */
  buildkit?: string;
}

export interface Built {
  digest?: string;
}

/** The name of an app's package, `apps/<app>/package.json`: what Turbo calls it. */
export async function packageName(ctx: Context, dir: string, app: string): Promise<string> {
  let text: string;
  try {
    text = await ctx.readFile(`${dir}/apps/${app}/package.json`);
  } catch {
    throw new UsageError(`apps/${app}/package.json is missing: turbo prune needs the app's package`);
  }
  const pkg = JSON.parse(text) as { name?: string };
  if (!pkg.name) throw new UsageError(`apps/${app}/package.json has no name`);
  return pkg.name;
}

/**
 * Turbo at the version the repo's lockfile has for its root, `turbo@<version>`,
 * which npx runs without an install. pnpm 11 and later write the package
 * manager's own document before the workspace's; the workspace's is the one
 * whose root lists turbo.
 */
export async function turboOf(ctx: Context, dir: string): Promise<string> {
  const text = await ctx.readFile(`${dir}/pnpm-lock.yaml`);
  for (const doc of parseAllDocuments(text)) {
    const lock = (Array.isArray(doc) ? undefined : doc.toJS()) as {
      importers?: Record<string, { devDependencies?: Record<string, { version?: string }> }>;
    } | null;
    const version = lock?.importers?.['.']?.devDependencies?.turbo?.version;
    if (version) return `turbo@${version}`;
  }
  throw new UsageError('pnpm-lock.yaml locks no turbo for the workspace root, which the repo’s verbs run');
}

/** The `docker buildx build` arguments for a context and a Dockerfile, so that the tests pin them. */
export function buildArgs(
  options: BuildOptions,
  context: string,
  dockerfile: string,
  metadataFile: string,
  builder?: string,
): string[] {
  const own =
    options.context === 'pruned'
      ? [
          '--build-arg',
          `BUILD_HASH=${options.hash}`,
          '--secret',
          'id=next-server-actions-encryption-key,env=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY',
          ...(options.npmrc ? ['--secret', `id=npmrc,src=${options.npmrc}`] : []),
        ]
      : [];
  return [
    'buildx',
    'build',
    context,
    '--file',
    dockerfile,
    '--platform',
    'linux/amd64',
    ...(builder ? ['--builder', builder] : []),
    '--build-arg',
    `APP=${options.app}`,
    ...own,
    ...options.refs.flatMap((ref) => ['--tag', ref]),
    '--output',
    'type=image,push=true,oci-mediatypes=true',
    '--provenance=false',
    '--sbom=false',
    '--metadata-file',
    metadataFile,
    '--progress',
    'plain',
  ];
}

/** The build as a step: BuildKit's output is the job's log, inherited and not captured. */
export function buildStep(args: string[], env: NodeJS.ProcessEnv): Step {
  return run('docker', args, { env, interactive: true });
}

/**
 * The builder: the remote one of the BuildKit service where one is given, made where missing; none, the machine's
 * Docker, otherwise. The apps of a repo publish at once, so another app's run can make it between this one's look
 * and its create, which buildx then refuses: a failed create is followed by a second look, and only a builder still
 * missing then is the create's error.
 */
async function builderFor(ctx: Context, options: BuildOptions): Promise<string | undefined> {
  if (!options.buildkit) return undefined;
  const there = async () => {
    try {
      await ctx.read('docker', ['buildx', 'inspect', BUILDER]);
      return true;
    } catch {
      return false;
    }
  };
  if (!ctx.dryRun && (await there())) return BUILDER;
  try {
    await ctx.apply([run('docker', ['buildx', 'create', '--name', BUILDER, '--driver', 'remote', options.buildkit])]);
  } catch (error) {
    if (!(await there())) throw error;
  }
  return BUILDER;
}

/** A pruned context of the app, in a new temporary directory; its build context is `<out>/full`. */
async function prunedContext(ctx: Context, options: BuildOptions, out: string): Promise<string> {
  const { root } = options;
  const context = join(out, 'full');
  // turbo writes the lockfile beside `full`, and leaves out the root
  // .dockerignore and an empty packages/ when the app uses none; the
  // Dockerfile wants all three.
  await ctx.apply([
    run(
      'npx',
      [
        '--yes',
        await turboOf(ctx, root),
        'prune',
        await packageName(ctx, root, options.app),
        '--docker',
        '--out-dir',
        out,
      ],
      { cwd: root },
    ),
    run('cp', [join(out, 'pnpm-lock.yaml'), join(context, 'pnpm-lock.yaml')]),
    run('cp', [join(root, '.dockerignore'), join(context, '.dockerignore')]),
    run('mkdir', ['-p', join(context, 'packages')]),
  ]);
  return context;
}

/** Build the app's image from its context and push it under its references. */
export async function build(ctx: Context, options: BuildOptions): Promise<Built> {
  const pruned = options.context === 'pruned';
  if (pruned && !options.encryptionKey)
    throw new UsageError(`apps/${options.app}: NEXT_SERVER_ACTIONS_ENCRYPTION_KEY is empty`);
  const { app } = options;
  const builder = await builderFor(ctx, options);
  const out = join(tmpdir(), `plx-ci-build-${randomBytes(4).toString('hex')}`);
  const context = pruned ? await prunedContext(ctx, options, out) : options.output;
  if (!pruned) await ctx.apply([run('mkdir', ['-p', out])]);
  const dockerfile = join(pruned ? context : options.root, 'apps', app, 'Dockerfile');
  const metadataFile = join(out, 'metadata.json');
  const env = {
    SOURCE_DATE_EPOCH: '0',
    ...(pruned ? { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: options.encryptionKey } : {}),
  };
  const t = Date.now();
  await ctx.apply([buildStep(buildArgs(options, context, dockerfile, metadataFile, builder), env)]);
  ctx.say(`build: ${app} ${Math.round((Date.now() - t) / 1000)}s`);
  const result: Built = {};
  if (!ctx.dryRun) {
    const meta = JSON.parse(await ctx.readFile(metadataFile)) as { 'containerimage.digest'?: string };
    result.digest = meta['containerimage.digest'];
    ctx.say(`build: ${options.refs.join(' ')} -> ${result.digest ?? '<no digest>'}`);
  }
  await ctx.apply([run('rm', ['-rf', out])]);
  return result;
}
