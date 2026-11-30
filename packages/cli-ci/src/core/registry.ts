// What a verb asks the forge's registry (§ 4 PLX-Delivery), where the published
// images and the `build-<hash>` tags live: whether it holds a manifest, with
// crane, which the job has logged in to the registry. Nothing is started here.
import type { Context } from '@plexus-ms/lib';
import { ExecError, orAbsent } from '@plexus-ms/lib';

export const imageName = (prefix: string, app: string): string => `${prefix.toLowerCase().replace(/\/$/, '')}/${app}`;

/** crane's answer that the registry holds no such manifest, or no such repository. */
const craneNotFound = (error: ExecError): boolean => /MANIFEST_UNKNOWN|NAME_UNKNOWN|\b404\b/.test(error.stderr);

/**
 * The digest of `ref` on a registry crane is logged in to, or undefined when
 * the registry says it holds no such manifest. Any other failure is an error:
 * a crane that cannot run or a login the registry refuses is the job's fault,
 * and reporting it as a missing image sends the reader after a build that ran.
 * Under --dry-run the failure is narrated and taken for absent, so a preview
 * runs where there is no crane or no login.
 */
export async function craneDigest(ctx: Context, ref: string): Promise<string | undefined> {
  try {
    return (await orAbsent(ctx.read('crane', ['digest', ref]), craneNotFound))?.trim() || undefined;
  } catch (error) {
    const why =
      error instanceof ExecError
        ? `could not look up ${ref}: ${error.message}`
        : `crane could not run to look up ${ref}; is it installed in this job?`;
    if (!ctx.dryRun) throw new Error(why, { cause: error });
    ctx.say(`[dry-run] ${why.split('\n')[0]}; taken for absent`);
    return undefined;
  }
}
