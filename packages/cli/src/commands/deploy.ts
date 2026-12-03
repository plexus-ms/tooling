// plx deploy [<host> <app>]: launch a released artifact into an
// execution environment (§ 6 PLX-Delivery), from a checkout of the app's
// source repo.
//
// lib's `deploy` does the work; this file maps the arguments and prints the
// live image. Exit code 1 when the app is not healthy at the end, rolled back
// or not. An empty option value is the same as an absent one, so a mount can
// always pass the flag. `-n` prints every ssh line the deploy would run.
//
// With neither host nor app, every app of the checkout that has a record in
// the environment is deployed at once (lib's `deployEnvironment`, whose header
// says how): the environment is --environment, else follows from the branch of
// the forge's run (GITHUB_EVENT_NAME, GITHUB_REF_NAME). In an app repo the
// images live at IMAGE_PREFIX, else ghcr.io/<owner of GITHUB_REPOSITORY>, the
// commit is --commit, else the checkout's HEAD, and --inventory is the
// operations repo's. In the operations repo (`isOperationsRepo`) none of the
// three is read or accepted: its inventory is its own and each app's image is
// the one its compose.yaml pins. Exit code 1 when any app failed.
//
//   plx deploy --environment staging --inventory ../operations/inventory
//   plx deploy --inventory ../operations/inventory       # on a push to main or develop in a job of the forge
//   plx deploy --environment production                  # in the operations repo: every app under apps/
//   plx deploy deploy@1.2.3.4 website --image ghcr.io/org/website:<sha>
//   plx deploy deploy@1.2.3.4 beszel            # third-party: image pinned in the file
//   plx deploy deploy@1.2.3.4 website -e staging --image …   # the staging deployment, /opt/stacks/website-staging
//   plx deploy deploy@1.2.3.4 website --image … --commit-sha <sha>
//                                               # the app shows it, where its file uses ${PLEXUS_COMMIT_SHA}
import { resolve } from 'node:path';
import {
  deploy,
  deployEnvironment,
  describeDeploy,
  ENVIRONMENT_BRANCHES,
  environmentOf,
  imagePrefix,
  isOperationsRepo,
  MARKER_FILE,
  UsageError,
  unreadableMarker,
} from '@plexus-ms/lib';
import type { Command } from 'commander';
import { contextOf } from '../program.ts';

interface Opts {
  image?: string;
  commitSha?: string;
  retries: string;
  environment?: string;
  appDir?: string;
  source?: string;
  inventory?: string;
  commit?: string;
  dir: string;
}

/** The options of the form for one app only, by the key of the option and as typed. */
const ONE_APP_FLAGS: [keyof Opts, string][] = [
  ['image', '--image'],
  ['commitSha', '--commit-sha'],
  ['appDir', '--app-dir'],
  ['source', '--source'],
];

/** The options of the form for a whole repo only. */
const REPO_FLAGS: [keyof Opts, string][] = [
  ['inventory', '--inventory'],
  ['commit', '--commit'],
];

export function register(program: Command): void {
  program
    .command('deploy')
    .description(
      'render the app’s compose file with the image pinned, stage it on the host, pull, migrate, swap, up, wait for the healthcheck, roll back on failure',
    )
    .argument('[host]', 'ssh target, deploy@host; with no host and app, every app of the checkout')
    .argument('[app]', 'the app, apps/<app> in the checkout')
    .option('--image <ref>', 'the image ref to pin; absent for a third-party app whose compose.yaml pins its own')
    .option(
      '--commit-sha <sha>',
      'the commit the deployment is started from, a full hash, pinned where its compose.yaml uses ${PLEXUS_COMMIT_SHA}; ignored where it does not',
    )
    .option('--retries <n>', 'looks at the app container’s health status, two seconds apart', '30')
    .option(
      '-e, --environment <name>',
      'the environment deployed into; decides the app dir’s slug (default: production; for every app, from the branch)',
    )
    .option(
      '--app-dir <path>',
      'the app dir on the host (default: /opt/stacks/<app>, or <app>-<environment> outside production)',
    )
    .option('--source <path>', 'the app’s dir in the checkout (default: apps/<app>)')
    .option(
      '--inventory <dir>',
      'in an app repo, with no host and app: the operations repo’s inventory, where each app’s target is',
    )
    .option(
      '--commit <sha>',
      'in an app repo, with no host and app: the commit whose images are deployed (default: the checkout’s HEAD)',
    )
    .option('-C, --dir <dir>', 'the checkout to read', '.')
    .action(async (host: string | undefined, app: string | undefined, opts: Opts, command: Command) => {
      const ctx = contextOf(command);
      if (host === undefined && app === undefined) {
        // An empty value is an absent one, so a mount can always pass the flag.
        const stray = ONE_APP_FLAGS.filter(([key]) => opts[key]);
        const dir = resolve(opts.dir);
        const operations = await isOperationsRepo(ctx, dir);
        if (stray.length > 0)
          throw new UsageError(
            `deploying every app takes no ${stray.map(([, flag]) => flag).join(', ')}: ${operations ? 'each app’s image is pinned in its compose.yaml' : 'each app’s image follows from the commit'}`,
          );
        if (operations) {
          const misplaced = REPO_FLAGS.filter(([key]) => opts[key]);
          if (misplaced.length > 0)
            throw new UsageError(
              `deploying every app of the operations repo takes no ${misplaced.map(([, flag]) => flag).join(', ')}: its inventory is its own and each app’s image is pinned in its compose.yaml`,
            );
        } else if (!opts.inventory) {
          const problem = await unreadableMarker(ctx, dir);
          throw new UsageError(
            `deploying every app needs --inventory, the operations repo’s${problem ? `; ${MARKER_FILE} here could not be read as a marker: ${problem}` : ''}`,
          );
        }
        if (opts.commit && !/^[0-9a-f]{40}$/.test(opts.commit))
          throw new UsageError(`--commit ${opts.commit}: a full commit hash, 40 hex digits in lower case`);
        const env = process.env;
        const environment = environmentOf(env.GITHUB_EVENT_NAME ?? '', env.GITHUB_REF_NAME ?? '', opts.environment);
        if (!environment)
          throw new UsageError(
            `no environment: pass --environment, or run on a push to ${Object.keys(ENVIRONMENT_BRANCHES).join(' or ')}`,
          );
        const everyone = { environment, retries: Number(opts.retries), dir };
        const result = await deployEnvironment(
          ctx,
          operations
            ? { ...everyone, operations }
            : {
                ...everyone,
                inventory: resolve(opts.inventory as string),
                prefix: imagePrefix(env),
                commit: opts.commit,
              },
        );
        ctx.result(result, () => '');
        if (!result.ok) process.exitCode = 1;
        return;
      }
      if (host === undefined || app === undefined) throw new UsageError('give both the host and the app, or neither');
      const misplaced = REPO_FLAGS.filter(([key]) => opts[key]).map(([, flag]) => flag);
      if (misplaced.length > 0)
        throw new UsageError(
          `${misplaced.join(', ')} belongs to the form for a whole repo, which takes no host and app (--commit-sha is the commit the one app shows)`,
        );
      const result = await deploy(ctx, {
        host,
        app,
        image: opts.image,
        commitSha: opts.commitSha,
        retries: Number(opts.retries),
        environment: opts.environment,
        appDir: opts.appDir,
        source: opts.source,
        dir: resolve(opts.dir),
      });
      ctx.result(result, describeDeploy);
      if (!result.healthy) process.exitCode = 1;
    });
}
