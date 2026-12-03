// The forge's CLI, `gh`, for a job that runs `plx update`, which asks the
// forge for the versions and opens the pull request with it. A runner that
// has one, as the forge's own runners and the environment image of a runner
// host do, is left as it is. Otherwise `ghOf` installs GH_VERSION with mise,
// which every job has before plx-ci, as mise's registry names it (`gh`, the
// aqua package cli/cli): `mise install gh@<version>`, then `mise bin-paths
// gh@<version>` for the directory that holds it, which needs the tool in no
// config file. Both run in the job's own temporary directory, so that no
// config file of a checkout is read, and, as the question whether the runner
// has gh, without the vault's credentials or the App's key. Later steps find it through the forge's
// GITHUB_PATH, which this step's own PATH does not see.
//
// The version is stated here and nowhere else in the code. The environment
// image pins the same version in its mise.toml (`gh`); a person moves the two
// together, and a test holds them equal.
import { type Context, run } from '@plexus-ms/lib';
import { withoutSecrets } from './vault.ts';

export const GH_VERSION = '2.106.0';

/**
 * The directory later steps put first on their PATH to find gh, or undefined
 * where the runner has gh, or under --dry-run, which installs nothing.
 */
export async function ghOf(ctx: Context, env: NodeJS.ProcessEnv, temp: string): Promise<string | undefined> {
  const { clean, blank } = withoutSecrets(env);
  const has = await ctx.read('gh', ['--version'], { env: clean }).then(
    () => true,
    () => false,
  );
  if (has) return undefined;
  const tool = `gh@${GH_VERSION}`;
  ctx.say(`${ctx.dryRun ? '[dry-run] ' : ''}this runner has no gh: installing ${GH_VERSION} with mise`);
  if (ctx.dryRun) return undefined;
  try {
    await ctx.apply([run('mise', ['install', tool], { cwd: temp, env: blank })]);
    const dir = (await ctx.read('mise', ['bin-paths', tool], { cwd: temp, env: clean })).trim();
    ctx.say(`installed gh ${GH_VERSION}`);
    return dir;
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT')
      throw new Error('cannot install gh: mise is not on this runner');
    throw error;
  }
}
