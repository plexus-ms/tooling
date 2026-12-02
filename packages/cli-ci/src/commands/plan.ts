// plx-ci plan [--deploy] [apps...]: the build hashes, the look-ups in the
// forge's registry and what the trusted cache holds (§ 8 PLX-Delivery),
// printed as one leg per app: whether it gets a large job, its e2e job, and
// the runner of that job from the strategy, its suite, and whether publish
// builds its image or tags the one there, and from what. The cache is asked
// through the repo's turbow, so in a job of the forge the plan's job starts
// the trusted cache first (core/plan.ts says how, and what it does when it
// cannot ask, in one line). With --deploy, the environment the run deploys
// into and each app's target there, from a checkout of the operations repo's
// inventory. Launches nothing: under hybrid, `plx-ci hybrid create-instances`
// reads the matrix next. Writes to GITHUB_OUTPUT, when that is set, matrix=,
// the legs with a large job, apps=, every leg, which publish fans out over,
// deploys= and environment=. Runs in the repo's mise environment, which gives
// it PLX_PLATFORM as it gives it to the build. From the environment:
// CI_STRATEGY; PLX_PLATFORM; PLX_TURBO_TRUSTED and its token, as turbow reads
// them; IMAGE_PREFIX or GITHUB_REPOSITORY, where the images live;
// GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT (they name the instances under
// hybrid); for --deploy GITHUB_EVENT_NAME, GITHUB_REF_NAME and GITHUB_SHA.
// crane on the PATH, logged in to the forge's registry.
//
//   plx-ci --json plan
//   plx-ci plan --deploy --inventory operations/inventory
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { environmentOf, imagePrefix, readDeployTargets, targetsIn } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { appsOf, outputsOf, plan, readHashes } from '../core/plan.ts';
import { contextOf } from '../program.ts';
import { need, settings, withStrategy } from './shared.ts';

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
      const all = apps.length > 0 ? apps : await appsOf(ctx, dir);
      const environment = opts.deploy
        ? environmentOf(env.GITHUB_EVENT_NAME ?? '', env.GITHUB_REF_NAME ?? '', opts.environment)
        : '';
      const { hashes, why } = await readHashes(ctx, dir, all);
      if (why)
        ctx.say(`the plan could not ask the trusted cache, so every task it would ask about counts as work: ${why}`);
      const result = await plan(ctx, dir, {
        apps: all,
        hashes,
        strategy: s.strategy,
        prefix: imagePrefix(process.env),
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
              `${l.large ? `e2e ${l.runner}` : 'no e2e'} ${l.app} ${l.hash} ${l.suites.join(' ') || '(no suite)'}; publish ${l.build ? `builds from ${l.context === 'output' ? 'the build output' : 'a pruned context'}` : 'tags'}`,
          ),
          ...r.deploys.map((l) => `deploy ${l.app} ${l.host} ${l.image}`),
        ].join('\n'),
      );
      if (env.GITHUB_OUTPUT)
        appendFileSync(
          env.GITHUB_OUTPUT,
          `${Object.entries(outputsOf(result))
            .map(([name, value]) => `${name}=${value}`)
            .join('\n')}\n`,
        );
    });
}
