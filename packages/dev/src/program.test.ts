import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UsageError } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { commands } from './commands/index.ts';
import { buildProgram, contextOf } from './program.ts';

/** The context a command gets with PLX_DRY_RUN set to `value`. */
async function contextWith(value: string): Promise<ReturnType<typeof contextOf>> {
  let seen: ReturnType<typeof contextOf> | undefined;
  commands.push((program: Command) => {
    program
      .command('test-probe')
      .description('test-only')
      .action((_opts, cmd: Command) => {
        seen = contextOf(cmd);
      });
  });
  const saved = process.env.PLX_DRY_RUN;
  process.env.PLX_DRY_RUN = value;
  try {
    await buildProgram().parseAsync(['test-probe'], { from: 'user' });
  } finally {
    commands.pop();
    if (saved === undefined) delete process.env.PLX_DRY_RUN;
    else process.env.PLX_DRY_RUN = saved;
  }
  assert.ok(seen);
  return seen;
}

test('PLX_DRY_RUN is read by its value: false is not a dry run, true is, and a wrong value is a usage error naming it', async () => {
  assert.equal((await contextWith('false')).dryRun, false);
  assert.equal((await contextWith('true')).dryRun, true);
  await assert.rejects(
    contextWith('yes'),
    (error: Error) => error instanceof UsageError && error.message.includes('PLX_DRY_RUN'),
  );
});
