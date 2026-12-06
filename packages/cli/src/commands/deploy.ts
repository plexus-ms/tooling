// plx deploy: every stack of the checkout that has a record in an
// environment, onto the host its record names, through the stack playbook
// (§ 6 PLX-Delivery). lib's `deploy` does the work, and its header says how,
// in order; this file maps the arguments and sets the exit code.
//
// The environment is --environment, else follows from the branch of the
// forge's run (GITHUB_EVENT_NAME, GITHUB_REF_NAME). The records are read from
// --inventory, the inventory directory of the operations repo, which is
// required in every repo, the operations repo too (`--inventory inventory`).
// The images are the commit's, --commit (a full hash, SHA-1 or SHA-256), else
// the checkout's HEAD. Arguments after `--` go to every run of
// ansible-playbook; an operand before it is refused. Exit code 1 when any
// stack failed or none was deployed. An empty option value is the same as an
// absent one, so a mount can always pass the flag.
//
//   plx deploy --environment staging --inventory ../operations/inventory
//   plx deploy --inventory operations/inventory          # in a job, on a push to a declared env/<name> branch
//   plx deploy -e production --inventory inventory -- -e stack_wait_timeout=180
import { resolve } from 'node:path';
import {
  declarationRefusal,
  deploy,
  describeBranches,
  environmentOf,
  readDeclaredEnvironments,
  UsageError,
} from '@plexus-ms/lib';
import type { Command } from 'commander';
import { contextOf, version } from '../program.ts';

interface Opts {
  environment?: string;
  inventory?: string;
  commit?: string;
  dir: string;
}

export function register(program: Command): void {
  program
    .command('deploy')
    .description(
      'deploy every stack of the checkout that has a record in the environment: render its compose file with each app’s image pinned by digest, run the stack playbook against its host, all stacks at once',
    )
    .argument('[ansible-playbook-arguments...]', 'after --: arguments for every run of ansible-playbook')
    .option(
      '-e, --environment <name>',
      'the environment deployed into (default: from the branch, in a job of the forge)',
    )
    .option('--inventory <dir>', 'the operations repo’s inventory, which holds each stack’s record')
    .option('--commit <sha>', 'the commit whose images are deployed (default: the checkout’s HEAD)')
    .option('-C, --dir <dir>', 'the checkout to read', '.')
    .action(async (operands: string[], opts: Opts, command: Command) => {
      const ctx = contextOf(command);
      const ansible = afterDoubleDash(command, operands);
      if (!opts.inventory)
        throw new UsageError(
          'plx deploy needs the inventory its records are read from: pass --inventory <the operations repo’s checkout>/inventory, which in the operations repo itself is --inventory inventory',
        );
      if (opts.commit && !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(opts.commit))
        throw new UsageError(`--commit ${opts.commit}: a full commit hash, 40 or 64 hex digits in lower case`);
      const env = process.env;
      const declared = await readDeclaredEnvironments(ctx, resolve(opts.dir));
      const environment = environmentOf(
        declared,
        env.GITHUB_EVENT_NAME ?? '',
        env.GITHUB_REF_NAME ?? '',
        opts.environment,
      );
      if (!environment)
        throw new UsageError(
          `no environment: pass --environment; ${declarationRefusal(declared) ?? `or run on a push to ${describeBranches(declared, 'or')}`}`,
        );
      const result = await deploy(ctx, {
        environment,
        inventory: resolve(opts.inventory),
        commit: opts.commit || undefined,
        dir: resolve(opts.dir),
        ansible,
        version,
      });
      ctx.result(result, () => '');
      if (!result.ok) process.exitCode = 1;
    });
}

/**
 * The operands that came after `--`, which commander gives with those before
 * it; an operand before it is a usage error, since the verb takes none.
 */
function afterDoubleDash(command: Command, operands: string[]): string[] {
  let root = command;
  while (root.parent) root = root.parent;
  const raw = (root as unknown as { rawArgs: string[] }).rawArgs;
  const at = raw.indexOf('--');
  const after = at < 0 ? 0 : raw.length - at - 1;
  const before = operands.slice(0, operands.length - after);
  if (before.length > 0)
    throw new UsageError(
      `plx deploy takes no operand (${before.join(' ')}); arguments for ansible-playbook go after --`,
    );
  return operands.slice(operands.length - after);
}
