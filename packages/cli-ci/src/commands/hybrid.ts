// Stays for the transition of the consumers that have not migrated; the issues
// labelled Contraction track its removal.
//
// plx-ci hybrid: the sweep of the throwaway instances that the removed strategy
// `hybrid` launched, run daily by the operations repo's housekeeping workflow.
//
// sweep-instances: delete every instance that is stopped or past its
// deadline and mail about it; a kept one is spared, mailed about again after
// seven days and deleted after fourteen. From the environment:
// EXOSCALE_API_KEY/_SECRET; SMTP_*, MAIL_* (optional, else no mail).
//
//   plx-ci -n hybrid sweep-instances      # lists, deletes nothing
import type { Command } from 'commander';
import { smtpFromEnv } from '../core/mail.ts';
import { sweepInstances } from '../core/sweepInstances.ts';
import { contextOf } from '../program.ts';
import { exoOf } from './shared.ts';

export function register(program: Command): void {
  const hybrid = program
    .command('hybrid')
    .description('what the transition keeps of the removed strategy hybrid: the sweep of its instances');

  hybrid
    .command('sweep-instances')
    .description(
      'delete every instance that is stopped or past its deadline and mail about it; a kept one goes after fourteen days',
    )
    .action(async (_opts: unknown, command: Command) => {
      const ctx = contextOf(command);
      const result = await sweepInstances(ctx, exoOf(ctx), { smtp: smtpFromEnv() });
      ctx.result(result, (r) => r.removed.map((x) => `${x.name} (${x.reason})`).join('\n'));
    });
}
