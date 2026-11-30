// plx-ci plan [--deploy] [apps...]: the build hashes and the look-ups in the
// forge's registry (§ 8 PLX-Delivery), printed as the matrix the e2e jobs and
// the publishes fan out over, one leg per app, each naming the runner of its
// e2e job from the strategy, its suite, and whether publish builds its image
// or tags the one there, and from what. With --deploy, the environment the
// run deploys into and each app's target there, from a checkout of the
// operations repo's inventory. Launches nothing: under hybrid, `plx-ci hybrid
// create-instances` reads the matrix next. Writes matrix=, deploys= and
// environment= to GITHUB_OUTPUT when that is set. Runs in the repo's mise
// environment, which gives it PLX_PLATFORM as it gives it to the build.
// From the environment: CI_STRATEGY; PLX_PLATFORM; IMAGE_PREFIX or
// GITHUB_REPOSITORY, where the images live; GITHUB_RUN_ID and
// GITHUB_RUN_ATTEMPT (they name the instances under hybrid); for --deploy
// GITHUB_EVENT_NAME, GITHUB_REF_NAME and GITHUB_SHA. crane on the PATH,
// logged in to the forge's registry.
//
//   plx-ci --json plan
//   plx-ci plan --deploy --inventory operations/inventory
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readDeployTargets, targetsIn } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { environmentOf, plan, readHashes } from '../core/plan.ts';
import { contextOf } from '../program.ts';
import { imagePrefix, need, settings, withStrategy } from './shared.ts';

interface Opts {
  strategy?: string;
  deploy?: boolean;
  environment?: string;
  inventory: string;
  dir: string;
}

export function register(program: Command): void {
  withStrategy(program.command('plan'))
    .description(
      'compute the build hashes, look the images up in the forge’s registry, and print the e2e jobs, publishes and deploys the run needs',
    )
    .argument('[apps...]', 'the apps (default: every directory under apps/)')
    .option('--deploy', 'plan the deploys too: the environment and each app’s target in it')
    .option('--environment <name>', 'the environment to deploy into (default: from the branch, main or develop)')
    .option('--inventory <dir>', 'the operations repo’s inventory, for --deploy', 'platform/inventory')
    .option('-C, --dir <dir>', 'the checkout to read', '.')
    .action(async (apps: string[], opts: Opts, command: Command) => {
      const ctx = contextOf(command);
      const s = settings(opts);
      const dir = resolve(opts.dir);
      const env = process.env;
      const all =
        apps.length > 0
          ? apps
          : (await ctx.readDir(`${dir}/apps`))
              .filter((e) => e.directory)
              .map((e) => e.name)
              .sort();
      const environment = opts.deploy
        ? environmentOf(env.GITHUB_EVENT_NAME ?? '', env.GITHUB_REF_NAME ?? '', opts.environment)
        : '';
      const result = await plan(ctx, dir, {
        apps: all,
        hashes: await readHashes(ctx, dir, all),
        strategy: s.strategy,
        prefix: imagePrefix(),
        // Only hybrid names anything after the run: its instances.
        run:
          s.strategy === 'hybrid'
            ? { runId: need('GITHUB_RUN_ID'), attempt: env.GITHUB_RUN_ATTEMPT || '1' }
            : { runId: env.GITHUB_RUN_ID || '0', attempt: env.GITHUB_RUN_ATTEMPT || '1' },
        deploy: environment
          ? {
              environment,
              targets: targetsIn(await readDeployTargets(ctx, resolve(opts.inventory)), environment),
              sha: need('GITHUB_SHA'),
            }
          : undefined,
      });
      ctx.result(result, (r) =>
        [
          ...r.legs.map(
            (l) =>
              `e2e ${l.app} ${l.hash} ${l.suite || '(no suite)'} ${l.runner}; publish ${l.build ? `builds from ${l.context === 'output' ? 'the build output' : 'a pruned context'}` : 'tags'}`,
          ),
          ...r.deploys.map((l) => `deploy ${l.app} ${l.host} ${l.image}`),
        ].join('\n'),
      );
      if (env.GITHUB_OUTPUT)
        appendFileSync(
          env.GITHUB_OUTPUT,
          [
            `matrix=${JSON.stringify(result.legs)}`,
            `deploys=${JSON.stringify(result.deploys)}`,
            `environment=${result.environment}`,
            '',
          ].join('\n'),
        );
    });
}
