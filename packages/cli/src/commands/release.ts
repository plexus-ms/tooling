// plx release [major|minor|patch]: tag `origin/main` with the repo's next
// version, push the tag and create a GitHub release that lists the commit
// subjects since the previous tag (§ 7.9 Decisions). lib's `release` does the
// work, and its header says how, in order; this file maps the arguments and
// prints the result. `minor` where no step is given. It moves no branch and
// deploys nothing: the order is release, then `plx promote`.
//
//   plx release                            # the next minor
//   plx release patch -C ../shop
//   plx -y --json release major            # without a terminal
import { resolve } from 'node:path';
import { RELEASE_STEPS, type ReleaseStep, release, renderReleased } from '@plexus-ms/lib';
import { Argument, type Command } from 'commander';
import { contextOf } from '../program.ts';

export function register(program: Command): void {
  program
    .command('release')
    .description(
      'tag origin/main with the next version, push the tag and create a GitHub release listing the commits since the last',
    )
    .addArgument(new Argument('[step]', 'how far the version moves').choices(RELEASE_STEPS).default('minor'))
    .option('-C, --dir <dir>', 'the checkout of the repo', '.')
    .action(async (step: ReleaseStep, opts: { dir: string }, command: Command) => {
      const ctx = contextOf(command);
      ctx.result(await release(ctx, resolve(opts.dir), step), renderReleased);
    });
}
