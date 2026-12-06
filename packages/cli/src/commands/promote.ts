// plx promote <name>: fast-forward `env/<name>` on the remote to the head of
// its declared source, `main` or another environment's branch, and create the
// branch when it does not exist (§ 6.8 Decisions). lib's `promote` does the
// work, and its header says how, in order; this file maps the arguments and
// prints the result. It takes no other argument and has no override. Of the
// checkout it reads the root marker of the repo the directory is in; it
// changes no file, branch or checked-out branch, only the remote-tracking refs
// it fetches and their reflogs. Under --dry-run (or PLX_DRY_RUN) the result line says that nothing was pushed
// and what would have been.
//
//   plx promote staging
//   plx -y promote production              # without a terminal
//   plx -n promote staging -C ../shop      # print what would be pushed
import { resolve } from 'node:path';
import { promote, renderPromoted } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { contextOf } from '../program.ts';

export function register(program: Command): void {
  program
    .command('promote')
    .description(
      'fast-forward env/<name> on the remote to where its declared source is, creating the branch when it does not exist',
    )
    .argument('<name>', 'a declared environment')
    .option('-C, --dir <dir>', 'the checkout to read the declaration from', '.')
    .action(async (name: string, opts: { dir: string }, command: Command) => {
      const ctx = contextOf(command);
      ctx.result(await promote(ctx, resolve(opts.dir), name), (promoted) => renderPromoted(promoted, ctx.dryRun));
    });
}
