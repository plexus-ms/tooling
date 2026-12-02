// plx-ci setup <repo|deploy>: prepare a job of an app repo's pipeline, once,
// after the checkout and mise, so that every later step is one command.
//
//   plx-ci setup repo
//   plx-ci setup deploy
import type { Command } from 'commander';
import { Argument } from 'commander';
import { JOBS, type Job, setup } from '../core/setup.ts';
import { contextOf } from '../program.ts';

export function register(program: Command): void {
  program
    .command('setup')
    .description('prepare a job: read what it needs from the vault, log it in, and hand later steps what they need')
    .addArgument(new Argument('<job>', 'what the job is for: repo, the repo verbs; deploy, plx deploy').choices(JOBS))
    .option('--private-packages', 'the repo installs private packages from the forge’s package registry')
    .action(async (job: Job, opts: { privatePackages?: boolean }, command: Command) => {
      await setup(contextOf(command), { job, privatePackages: opts.privatePackages });
    });
}
