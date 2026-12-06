// plx-ci setup with an option of another kind of job: a mistake in the arguments, which fails in one line that names
// the kind the option belongs to, before anything is read or started, rather than an option accepted and ignored.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runJob } from '../testing/job.ts';

const CONNECT = { OP_CONNECT_HOST: 'http://localhost:8080', OP_CONNECT_TOKEN: 'connect-token' };

for (const [args, belongs] of [
  [['deploy', '--publishes', 'npm'], /--publishes is an option of the job repo, not of deploy/],
  [['changeset', '--publishes', 'images'], /--publishes is an option of the job repo, not of changeset/],
  [['update', '--publishes', 'github'], /--publishes is an option of the job repo, not of update/],
  [
    ['deploy', '--private-packages'],
    /--private-packages is an option of the jobs repo, changeset and update, not of deploy/,
  ],
  [['promote', '--publishes', 'npm'], /--publishes is an option of the job repo, not of promote/],
  [
    ['promote', '--private-packages'],
    /--private-packages is an option of the jobs repo, changeset and update, not of promote/,
  ],
] as const)
  test(`setup ${args.join(' ')} is refused in one line that names the kind the option belongs to`, () => {
    const job = runJob([...args], { env: CONNECT });
    assert.equal(job.status, 2, job.log);
    assert.match(job.log, belongs);
    assert.equal(job.log.trim().split('\n').length, 1, job.log);
    assert.deepEqual(job.calls, []);
    assert.deepEqual([job.output, job.env], [{}, {}]);
  });

test('--operations-repo is an option of no job: a deploy reads only its own repo', () => {
  const job = runJob(['deploy', '--operations-repo', 'operations'], { env: CONNECT });
  assert.notEqual(job.status, 0, job.log);
  assert.match(job.log, /unknown option '--operations-repo'/);
  assert.deepEqual(job.calls, []);
});

test('an option of its own kind, named with its default, is no mistake', () => {
  for (const args of [['repo', '--publishes', 'images']]) {
    const job = runJob(args, {
      env: CONNECT,
      vault: { 'op://acme-ci/repo_web/server-actions-key': 'k' },
    });
    assert.notEqual(job.status, 2, job.log);
  }
});
