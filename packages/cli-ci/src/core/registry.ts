// What a verb asks the forge's registry (§ 4 PLX-Delivery), where the published
// images and the `build-<hash>` tags live: whether it holds a manifest. The
// image helper asks with Docker's buildx, which it builds with and which
// reads Docker's login; the plan and the display versions ask with crane,
// which their job has logged in to the registry. Nothing is started here.
import type { Context } from '@plexus-ms/lib';
import { ExecError, orAbsent } from '@plexus-ms/lib';

export const imageName = (prefix: string, app: string): string => `${prefix.toLowerCase().replace(/\/$/, '')}/${app}`;

/** crane's answer that the registry holds no such manifest, or no such repository. */
const craneNotFound = (error: ExecError): boolean => /MANIFEST_UNKNOWN|NAME_UNKNOWN|\b404\b/.test(error.stderr);

/** buildx's answer that the registry holds no such manifest, or no such repository: `ERROR: <ref>: not found`. */
const buildxNotFound = (error: ExecError): boolean => /: not found\s*$/m.test(error.stderr);

/**
 * The digest of `ref`, or undefined when the registry says it holds no such
 * manifest, asked by `command` with `args`. Any other failure is an error: a
 * tool that cannot run or a login the registry refuses is the job's fault,
 * and reporting it as a missing image sends the reader after a build that
 * ran. Under --dry-run the failure is narrated and taken for absent, so a
 * preview runs where there is no tool or no login.
 */
async function digestOf(
  ctx: Context,
  ref: string,
  command: string,
  args: string[],
  notFound: (error: ExecError) => boolean,
  digest: (answer: string) => string | undefined,
): Promise<string | undefined> {
  try {
    const answer = await orAbsent(ctx.read(command, args), notFound);
    return answer === undefined ? undefined : digest(answer);
  } catch (error) {
    const why =
      error instanceof ExecError
        ? `could not look up ${ref}: ${error.message}`
        : `${command} could not run to look up ${ref}; is it installed in this job?`;
    if (!ctx.dryRun) throw new Error(why, { cause: error });
    ctx.say(`[dry-run] ${why.split('\n')[0]}; taken for absent`);
    return undefined;
  }
}

/** The digest of `ref` as crane sees it, logged in by the job. */
export const craneDigest = (ctx: Context, ref: string): Promise<string | undefined> =>
  digestOf(ctx, ref, 'crane', ['digest', ref], craneNotFound, (answer) => answer.trim() || undefined);

/** The digest of `ref` as Docker's buildx sees it, with Docker's login. */
export const imageDigest = (ctx: Context, ref: string): Promise<string | undefined> =>
  digestOf(
    ctx,
    ref,
    'docker',
    ['buildx', 'imagetools', 'inspect', '--format', '{{json .Manifest}}', ref],
    buildxNotFound,
    (answer) => (JSON.parse(answer) as { digest?: string }).digest || undefined,
  );
