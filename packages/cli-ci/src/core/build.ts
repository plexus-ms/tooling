// Build one app's image and push it (§ 4 PLX-Delivery), for publish, which
// builds only an image the forge's registry lacks. An app's image is made in
// one of two ways, by what its Dockerfile is, the context the plan gives it
// (plan.ts's imageContextOf):
//
//   output   an app from app-nextjs: its Dockerfile only copies the one
//            directory its build leaves (apps/<app>/.next/standalone), and
//            that directory is the build context. It is restored by the
//            repo's own verb, `mise run build <app>`, which a job runs
//            against the trusted cache, where the app's e2e job left it; the
//            directory is removed first, so that the image holds the restore
//            and nothing a server or an earlier build wrote there. A miss
//            builds the app, with the app's key, as the e2e job did. The
//            output must hold apps/<app>/.next/BUILD_ID, the build's hash
//            (generateBuildId in the template's next.config.ts), equal to
//            the hash the image is tagged with: an output of another hash, or
//            none where the Dockerfile's WORKDIR looks, is refused.
//   pruned   an app with a Dockerfile of its own builds itself in it, from
//            `turbo prune <app's package> --docker` (the Turbo the lockfile
//            has) into a temporary directory: `json/` with the package
//            manifests alone, `full/` with the app and the workspace packages
//            it uses, whole, and the lockfile reduced to them beside the two.
//            The build context is `full/`, with the lockfile and the repo's
//            root .dockerignore copied in and an empty packages/ made where
//            the app uses none; the Dockerfile is apps/<app>/docker/Dockerfile
//            in it, given BUILD_HASH, the app's key as a BuildKit secret and,
//            where the job has one, the npmrc of the tenant's private
//            packages. `json/` goes unused. The directory is removed after.
//
// Either way the image is built for linux/amd64 and pushed under build-<hash>
// and the commit, with no layer cache, SOURCE_DATE_EPOCH fixing the times
// BuildKit sets, and no provenance or SBOM, so that the manifest is the image
// and nothing else. No rewrite-timestamp: the runner's Docker of the forge
// refuses it beside the unpack of its image store, and an image is built once
// per hash, so no two builds of it are compared. BuildKit's log is the
// job's, at every verbosity. Where the build runs is told apart at this step
// by BUILDKIT_HOST alone, which knows no strategy: a slot of a runner host,
// under on-prem and hybrid, is handed the address of the host's BuildKit
// service there (actions_runners, from the port the service listens on), and
// the build goes through a buildx builder of the remote driver to it,
// plexus-buildkit, made where the machine has none of the name yet; without
// it, as on the forge's runners under github, the runner's own Docker builds
// (the default builder). The push uses the login of the job's
// ~/.docker/config.json, which BuildKit is handed through the build's session.
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context, Step } from '@plexus-ms/lib';
import { run, UsageError } from '@plexus-ms/lib';
import { type ImageContext, packageName, turboOf } from './plan.ts';

/** The buildx builder of the remote driver that reaches it. */
export const BUILDER = 'plexus-buildkit';

export interface BuildOptions {
  app: string;
  /** Turbo's hash of the app's build task; the image's tag build-<hash> and its build ID. */
  hash: string;
  /** The commit, the image's second tag. */
  sha: string;
  /** The image, `<prefix>/<app>`, without a tag. */
  image: string;
  /** What the image is made from. */
  context: ImageContext;
  /** The checkout. */
  dir: string;
  /** The app's server-actions key: for a build of the output that misses the cache, or a secret of a Dockerfile of its own. */
  encryptionKey: string;
  /** A user-level npmrc with the token of the tenant's private package registry, a secret of a Dockerfile of its own. */
  npmrc?: string;
  /** The BuildKit service to build through, `tcp://<address>:<port>` (BUILDKIT_HOST); without it the runner's Docker. */
  buildkit?: string;
}

export interface Built {
  tags: string[];
  digest?: string;
}

/** The output directory of an app from app-nextjs: the build context of its image. */
export const outputOf = (dir: string, app: string): string => join(dir, 'apps', app, '.next', 'standalone');

/** The `docker buildx build` arguments for a context and a Dockerfile, so that the tests pin them. */
export function buildArgs(
  options: BuildOptions,
  context: string,
  dockerfile: string,
  metadataFile: string,
  builder?: string,
): string[] {
  const { app, image } = options;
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
    `APP=${app}`,
    ...own,
    '--tag',
    `${image}:build-${options.hash}`,
    '--tag',
    `${image}:${options.sha}`,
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

/** The builder: the remote one of the BuildKit service where one is given, made where missing; none, the runner's Docker, otherwise. */
async function builderFor(ctx: Context, options: BuildOptions): Promise<string | undefined> {
  if (!options.buildkit) return undefined;
  if (!ctx.dryRun) {
    try {
      await ctx.read('docker', ['buildx', 'inspect', BUILDER]);
      return BUILDER;
    } catch {}
  }
  await ctx.apply([run('docker', ['buildx', 'create', '--name', BUILDER, '--driver', 'remote', options.buildkit])]);
  return BUILDER;
}

/** The output restored by the repo's verb into a clean directory, refused unless it is the build of `hash`. */
async function restoreOutput(ctx: Context, options: BuildOptions): Promise<string> {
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

/** A pruned context of the app, in a new temporary directory; its build context is `<out>/full`. */
async function prunedContext(ctx: Context, options: BuildOptions, out: string): Promise<string> {
  const { dir } = options;
  const context = join(out, 'full');
  // turbo writes the lockfile beside `full`, and leaves out the root
  // .dockerignore and an empty packages/ when the app uses none; the
  // Dockerfile wants all three.
  await ctx.apply([
    run(
      'npx',
      [
        '--yes',
        await turboOf(ctx, dir),
        'prune',
        await packageName(ctx, dir, options.app),
        '--docker',
        '--out-dir',
        out,
      ],
      { cwd: dir },
    ),
    run('cp', [join(out, 'pnpm-lock.yaml'), join(context, 'pnpm-lock.yaml')]),
    run('cp', [join(dir, '.dockerignore'), join(context, '.dockerignore')]),
    run('mkdir', ['-p', join(context, 'packages')]),
  ]);
  return context;
}

/** Build the app's image from its context and push it under build-<hash> and the commit. */
export async function build(ctx: Context, options: BuildOptions): Promise<Built> {
  if (!options.encryptionKey) throw new UsageError('NEXT_SERVER_ACTIONS_ENCRYPTION_KEY is empty');
  const { app } = options;
  const builder = await builderFor(ctx, options);
  const out = join(tmpdir(), `plx-ci-build-${randomBytes(4).toString('hex')}`);
  const pruned = options.context === 'pruned';
  const context = pruned ? await prunedContext(ctx, options, out) : await restoreOutput(ctx, options);
  if (!pruned) await ctx.apply([run('mkdir', ['-p', out])]);
  const dockerfile = join(pruned ? context : options.dir, 'apps', app, 'docker', 'Dockerfile');
  const metadataFile = join(out, 'metadata.json');
  const env = {
    SOURCE_DATE_EPOCH: '0',
    ...(pruned ? { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: options.encryptionKey } : {}),
  };
  const t = Date.now();
  await ctx.apply([buildStep(buildArgs(options, context, dockerfile, metadataFile, builder), env)]);
  ctx.say(`build: ${app} ${Math.round((Date.now() - t) / 1000)}s`);
  const tags = [`build-${options.hash}`, options.sha];
  const result: Built = { tags };
  if (!ctx.dryRun) {
    const meta = JSON.parse(await ctx.readFile(metadataFile)) as { 'containerimage.digest'?: string };
    result.digest = meta['containerimage.digest'];
    ctx.say(`build: ${options.image} ${tags.join(' ')} -> ${result.digest ?? '<no digest>'}`);
  }
  await ctx.apply([run('rm', ['-rf', out])]);
  return result;
}
