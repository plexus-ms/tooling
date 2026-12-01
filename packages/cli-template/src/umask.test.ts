// The suites that write files do not depend on the umask of the shell that runs
// them: each is run here as a process under other umasks, and passes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { test } from 'node:test';
import { put, scratch } from './testing/run.ts';

const SUITES = [
  'directories.test.ts',
  'merge-command.test.ts',
  'read-render.test.ts',
  'render-command.test.ts',
  'update.test.ts',
];

for (const umask of ['002', '077']) {
  test(`the suites that write files pass under umask ${umask}`, () => {
    const run = spawnSync(
      'sh',
      [
        '-c',
        `umask ${umask} && exec "$0" --test ${SUITES.map((s) => `"${import.meta.dirname}/${s}"`).join(' ')}`,
        process.execPath,
      ],
      { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
}

test('a render takes the process umask for the mode of what it writes', () => {
  const s = scratch();
  try {
    put(s.dir, {
      'tpl/template.yml': 'name: tpl\n',
      'tpl/files/plain.txt': 'plain\n',
      'tpl/files/run.sh': { text: '#!/bin/sh\n', mode: 0o755 },
    });
    mkdirSync(s.path('out-077'));
    const run = spawnSync(
      'sh',
      [
        '-c',
        `umask 077 && exec "$0" "$@"`,
        process.execPath,
        new URL('./bin.ts', import.meta.url).pathname,
        'render',
        s.path('out-077'),
        s.path('tpl'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(statSync(s.path('out-077/plain.txt')).mode & 0o777, 0o600);
    assert.equal(statSync(s.path('out-077/run.sh')).mode & 0o777, 0o700);
  } finally {
    s.remove();
  }
});
