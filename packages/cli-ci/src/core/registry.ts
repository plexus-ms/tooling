// What a verb asks the forge's registry (§ 4 PLX-Delivery), where the published
// images and the `build-<hash>` tags live: whether it holds a manifest. The
// image helper asks with Docker's buildx, which it builds with and which reads
// Docker's login. Nothing is started here.
import type { Context } from '@plexus-ms/lib';
import { ExecError, orAbsent } from '@plexus-ms/lib';

/** buildx's answer that the registry holds no such manifest, or no such repository: `ERROR: <ref>: not found`. */
const notFound = (error: ExecError): boolean => /: not found\s*$/m.test(error.stderr);

/**
 * The digest of `ref` as Docker's buildx sees it, with Docker's login, or
 * undefined when the registry says it holds no such manifest. Any other
 * failure is an error: a tool that cannot run or a login the registry refuses
 * is the job's fault, and reporting it as a missing image sends the reader
 * after a build that ran. Under --dry-run the failure is narrated and taken
 * for absent, so a preview runs where there is no tool or no login.
 */
export async function imageDigest(ctx: Context, ref: string): Promise<string | undefined> {
  try {
    const answer = await orAbsent(
      ctx.read('docker', ['buildx', 'imagetools', 'inspect', '--format', '{{json .Manifest}}', ref]),
      notFound,
    );
    return answer === undefined ? undefined : (JSON.parse(answer) as { digest?: string }).digest || undefined;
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
