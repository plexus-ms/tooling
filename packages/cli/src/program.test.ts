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
      .command('probe')
      .description('test-only')
      .action((_opts, cmd: Command) => {
        seen = contextOf(cmd);
      });
  });
  try {
    await buildProgram().parseAsync(['-n', '-vv', '-y', '--json', 'probe'], { from: 'user' });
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

test('update runs in many repos with -r; no command named propagate is left', () => {
  const program = buildProgram();
  const update = program.commands.find((c) => c.name() === 'update');
  assert.ok(update);
  assert.match(update.helpInformation(), /-r, --recursive/);
  assert.match(update.helpInformation(), /^ {2}--reviewer <login> /m, '--reviewer has no short form');
  assert.equal(
    program.commands.find((c) => c.name() === 'propagate'),
    undefined,
  );
});

/** The context a command gets for `args` with PLX_DRY_RUN set to `value` (unset where undefined). */
async function contextWith(value: string | undefined, args: string[] = []): Promise<ReturnType<typeof contextOf>> {
  let seen: ReturnType<typeof contextOf> | undefined;
  commands.push((program: Command) => {
    program
      .command('probe')
      .description('test-only')
      .action((_opts, cmd: Command) => {
        seen = contextOf(cmd);
      });
  });
  const saved = process.env.PLX_DRY_RUN;
  if (value === undefined) delete process.env.PLX_DRY_RUN;
  else process.env.PLX_DRY_RUN = value;
  try {
    await buildProgram().parseAsync([...args, 'probe'], { from: 'user' });
  } finally {
    commands.pop();
    if (saved === undefined) delete process.env.PLX_DRY_RUN;
    else process.env.PLX_DRY_RUN = saved;
  }
  assert.ok(seen);
  return seen;
}

test('PLX_DRY_RUN is a dry run by its value: true and 1 are, unset, empty, false and 0 are not', async () => {
  for (const [value, dry] of [
    ['true', true],
    ['1', true],
    [undefined, false],
    ['', false],
    ['false', false],
    ['0', false],
  ] as const)
    assert.equal((await contextWith(value)).dryRun, dry, String(value));
});

test('any other value of PLX_DRY_RUN is a usage error that names the variable', async () => {
  for (const value of ['yes', 'TRUE', '2', ' true'])
    await assert.rejects(
      contextWith(value),
      (error: Error) =>
        error instanceof UsageError && /PLX_DRY_RUN/.test(error.message) && error.message.includes(value),
      value,
    );
});

test('-n is a dry run whatever PLX_DRY_RUN holds', async () => {
  for (const value of ['false', '0', '']) assert.equal((await contextWith(value, ['-n'])).dryRun, true, value);
});
