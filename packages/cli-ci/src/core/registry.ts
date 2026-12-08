// What a verb asks the forge's registry (§ 4 PLX-Delivery), where the published
// images and the `build-<hash>` tags live: whether it holds a manifest, and
// the config of the image it names. The image helper asks with Docker's buildx,
// which it builds with and which reads Docker's login. Nothing is started here.
import type { Context } from '@plexus-ms/lib';
import { ExecError, orAbsent } from '@plexus-ms/lib';

/** buildx's answer that the registry holds no such manifest, or no such repository: `ERROR: <ref>: not found`. */
const notFound = (error: ExecError): boolean => /: not found\s*$/m.test(error.stderr);

/** The part of an image's config a verb reads. */
export interface ImageConfig {
  Env?: string[];
  Labels?: Record<string, string>;
}

/**
 * buildx's answer about `ref` in `format`, or undefined when the registry says it holds no such manifest. Any other
 * failure is an error: a tool that cannot run or a login the registry refuses is the job's fault, and reporting it as
 * a missing image sends the reader after a build that ran. Under --dry-run the failure is narrated and taken for
 * absent, so a preview runs where there is no tool or no login.
 */
async function inspect(ctx: Context, ref: string, format: string): Promise<string | undefined> {
  try {
    return await orAbsent(ctx.read('docker', ['buildx', 'imagetools', 'inspect', '--format', format, ref]), notFound);
  } catch (error) {
    const why =
      error instanceof ExecError
        ? `could not look up ${ref}: ${error.message}`
        : `docker could not run to look up ${ref}; is it installed in this job?`;
    if (!ctx.dryRun) throw new Error(why, { cause: error });
    ctx.say(`[dry-run] ${why.split('\n')[0]}; taken for absent`);
    return undefined;
  }
}

/** The digest of `ref` as Docker's buildx sees it, with Docker's login, or undefined where the registry holds none. */
export async function imageDigest(ctx: Context, ref: string): Promise<string | undefined> {
  const answer = await inspect(ctx, ref, '{{json .Manifest}}');
  return answer === undefined ? undefined : (JSON.parse(answer) as { digest?: string }).digest || undefined;
}

/**
 * The config of the image `ref` names, or undefined where the registry holds none; a manifest that names no one image,
 * an index of several, answers an empty config.
 */
export async function imageConfig(ctx: Context, ref: string): Promise<ImageConfig | undefined> {
  const answer = await inspect(ctx, ref, '{{json .Image}}');
  return answer === undefined ? undefined : ((JSON.parse(answer) as { config?: ImageConfig }).config ?? {});
}
