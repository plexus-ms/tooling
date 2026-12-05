// Build one app's image and push it (§ 4 PLX-Delivery), for an image the
// forge's registry lacks. Every app's image is made one way, whatever its
// toolchain: the build context is the app's directory, apps/<app>/ of the
// checkout, as the app's build left it, filtered by the app's .dockerignore;
// the Dockerfile is apps/<app>/Dockerfile, which only copies from that context
// what the image needs, and is given the app's name as APP. Nothing is built
// or restored here: the repo's build has run before.
//
// The image is built for linux/amd64 and pushed under the two references the
// caller names, build-<hash> and the commit, with no layer cache,
// SOURCE_DATE_EPOCH fixing the times BuildKit sets, and no provenance or SBOM,
// so that the manifest is the image and nothing else: one OCI image manifest
// for linux/amd64, its config and its layers. No rewrite-timestamp: the
// runner's Docker of the forge refuses it beside the unpack of its image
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
import { run } from '@plexus-ms/lib';

/** The buildx builder of the remote driver that reaches it. */
export const BUILDER = 'plexus-buildkit';

export interface BuildOptions {
  app: string;
  /** The checkout's root. */
  root: string;
  /** The references the image is pushed under: build-<hash> and the commit's. */
  refs: string[];
  /** The BuildKit service to build through, `tcp://<address>:<port>` (BUILDKIT_HOST); without it the machine's Docker. */
  buildkit?: string;
}

export interface Built {
  digest?: string;
}

/** The `docker buildx build` arguments for a context and a Dockerfile, so that the tests pin them. */
export function buildArgs(
  options: BuildOptions,
  context: string,
  dockerfile: string,
  metadataFile: string,
  builder?: string,
): string[] {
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
 * Docker, otherwise. Another run on the same machine can make it between this one's look and its create, which
 * buildx then refuses: a failed create is followed by a second look, and only a builder still missing then is the
 * create's error.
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

/** Build the app's image from its directory and push it under its references. */
export async function build(ctx: Context, options: BuildOptions): Promise<Built> {
  const { app } = options;
  const builder = await builderFor(ctx, options);
  const context = join(options.root, 'apps', app);
  // The metadata file, which says the digest pushed, lies outside the context.
  const out = join(tmpdir(), `plx-ci-build-${randomBytes(4).toString('hex')}`);
  await ctx.apply([run('mkdir', ['-p', out])]);
  const metadataFile = join(out, 'metadata.json');
  const t = Date.now();
  const args = buildArgs(options, context, join(context, 'Dockerfile'), metadataFile, builder);
  await ctx.apply([buildStep(args, { SOURCE_DATE_EPOCH: '0' })]);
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
