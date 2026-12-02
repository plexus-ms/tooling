import assert from 'node:assert/strict';
import { test } from 'node:test';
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

test('the commands are setup and image, those of display versions, and hybrid with the instances’ three; none takes a strategy', () => {
  const program = buildProgram();
  const names = program.commands.map((c) => c.name());
  assert.deepEqual(names, ['setup', 'image', 'display-versions', 'tag-display-version', 'hybrid']);
  for (const command of program.commands)
    assert.ok(!command.options.some((o) => o.long === '--strategy'), `${command.name()} takes --strategy`);
  const hybrid = program.commands.find((c) => c.name() === 'hybrid');
  assert.deepEqual(
    hybrid?.commands.map((c) => c.name()),
    ['create-instances', 'destroy-instances', 'sweep-instances'],
  );
});
