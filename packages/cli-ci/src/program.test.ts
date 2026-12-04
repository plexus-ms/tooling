import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UsageError } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { commands } from './commands/index.ts';
import { buildProgram, contextOf } from './program.ts';

test('global options reach a command through its context', async () => {
  let seen: ReturnType<typeof contextOf> | undefined;
  commands.push((program: Command) => {
    program
      .command('test-probe')
      .description('test-only')
      .action((_opts, cmd: Command) => {
        seen = contextOf(cmd);
      });
  });
  try {
    await buildProgram().parseAsync(['-n', '-vv', '-y', '--json', 'test-probe'], { from: 'user' });
  } finally {
    commands.pop();
  }
  assert.ok(seen);
  assert.equal(seen.dryRun, true);
  assert.equal(seen.verbose, 2);
  assert.equal(seen.yes, true);
  assert.equal(seen.json, true);
});

test('help lists the global options', () => {
  const help = buildProgram().helpInformation();
  for (const flag of ['--dry-run', '--verbose', '--quiet', '--yes', '--json', '--version'])
    assert.match(help, new RegExp(flag));
});

test('the commands are setup, image and hybrid with the sweep alone; none takes a strategy', () => {
  const program = buildProgram();
  const names = program.commands.map((c) => c.name());
  assert.deepEqual(names, ['setup', 'image', 'hybrid']);
  for (const command of program.commands)
    assert.ok(!command.options.some((o) => o.long === '--strategy'), `${command.name()} takes --strategy`);
  const hybrid = program.commands.find((c) => c.name() === 'hybrid');
  assert.deepEqual(
    hybrid?.commands.map((c) => c.name()),
    ['sweep-instances'],
  );
});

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
