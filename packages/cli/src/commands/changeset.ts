// plx changeset [dir]: the changeset a dependency bump owes (§ 5 PLX-Delivery).
//
// lib's `readChangeset` reads what the branch changed since its merge base and
// plans the one file; this file maps the arguments, applies the plan and
// prints the result: the releases owed, or that nothing is. Deterministic, so
// the bot's rebase and a rerun are no-ops; `-n` prints the file it would write.
// `--commit` also commits the file as plx[bot] and pushes it to the branch,
// past the hooks, and does neither where the branch holds it already (lib's
// `commitChangeset`): the one step of the bot's pull request that writes.
//
//   plx changeset                              # in a package repo, on the bot's branch
//   plx changeset --commit                     # the step of the job changeset of on_pr
//   plx changeset --base origin/main -n .
import { resolve } from 'node:path';
import { type Changeset, commitChangeset, readChangeset } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { contextOf } from '../program.ts';

export function register(program: Command): void {
  program
    .command('changeset')
    .description(
      'write the changeset a dependency bump owes: a patch per package whose runtime dependencies or shipped source moved',
    )
    .argument('[dir]', 'a checkout of the package repo, on the bump branch', '.')
    .option('--base <ref>', 'the trunk the branch is diffed against, at the merge base', 'origin/main')
    .option('--branch <name>', 'the branch name that names the file (default: the checked-out branch)')
    .option(
      '--commit',
      'commit the file as plx[bot] and push it to the checked-out branch on origin, running no hook; nothing where the branch holds it already',
    )
    .action(async (dir: string, opts: { base: string; branch?: string; commit?: boolean }, command: Command) => {
      const ctx = contextOf(command);
      const root = resolve(dir);
      const changeset = await readChangeset(ctx, root, opts.base, opts.branch);
      const commit = opts.commit ? await commitChangeset(ctx, root, changeset) : [];
      await ctx.apply([...changeset.plan, ...commit]);
      ctx.result(changeset, renderChangeset);
    });
}

export function renderChangeset(c: Changeset): string {
  const releases = Object.entries(c.releases);
  if (releases.length === 0) return `✓ nothing owed; no ${c.path}`;
  return [`✓ ${c.path}`, ...releases.map(([name, bump]) => `  ${name}: ${bump}`)].join('\n');
}
