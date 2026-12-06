// plx-ci setup promote <environment>: the job that promotes an environment promotes the commit whose run it follows,
// and only that one. The step is handed the followed run's commit (FOLLOWED_COMMIT) and asks the remote for the head
// of the environment's source; where they differ, it hands the later `plx promote` the variable PLX_DRY_RUN, so that
// the job ends green with nothing pushed, and says one line that the newer commit's own run promotes.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { DRY_RUN_VARIABLE } from '@plexus-ms/lib';
import { runJob } from '../testing/job.ts';

const APP = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});
const FORGE_APP = { GH_CLIENT_ID: 'Iv23acmeclientid', GH_PRIVATE_KEY: APP.privateKey };
/** `staging` promotes itself from main, `production` from staging. */
const MARKER =
  '---\nenvironments:\n  staging:\n    promotes_from: main\n    auto_promote: true\n  production:\n    promotes_from: staging\n---\n';
const shown = (log: string) => log.split('\n').filter((l) => l && !l.startsWith('::add-mask::'));
/** The job as the forge starts it after a run of `commit`: nothing but the commit varies. */
const job = (args: string[], origin: Record<string, number>, followed: (c: Record<string, string[]>) => string) =>
  runJob(args, {
    marker: MARKER,
    origin,
    env: (commits) => ({ ...FORGE_APP, FOLLOWED_COMMIT: followed(commits) }),
  });

test('a followed run whose commit is the head of the source promotes: the later step is left as it is', () => {
  const run = job(['promote', 'staging'], { main: 3 }, (c) => c.main?.at(-1) ?? '');
  assert.equal(run.status, 0, run.log);
  assert.deepEqual(run.output, { 'app-token': 'ghs_web' });
  assert.deepEqual(run.env, {});
  assert.doesNotMatch(run.log, /newer commit/);
});

test('a followed run whose commit is behind the head of the source promotes nothing and says why in one line, with exit 0', () => {
  const run = job(['promote', 'staging'], { main: 3 }, (c) => c.main?.at(-2) ?? '');
  assert.equal(run.status, 0, run.log);
  assert.deepEqual(run.env, { PLX_DRY_RUN: 'true' });
  const [line, ...more] = shown(run.log).filter((l) => /newer commit/.test(l));
  assert.deepEqual(more, [], run.log);
  assert.match(line ?? '', /main is at [0-9a-f]{7}, not at [0-9a-f]{7}.*the run of the newer commit promotes/);
  assert.deepEqual(run.output, { 'app-token': 'ghs_web' }, 'the later checkout still has its token');
});

test('the line of the skip is a notice of the run on the forge, and a plain line elsewhere', () => {
  const behind = (c: Record<string, string[]>) => c.main?.at(-2) ?? '';
  const forge = job(['promote', 'staging'], { main: 3 }, behind);
  assert.match(forge.log, /^::notice::main is at [0-9a-f]{7}, not at [0-9a-f]{7}.*newer commit promotes$/m);
  assert.equal(shown(forge.log).filter((l) => /newer commit/.test(l)).length, 1, 'once, as the notice');
  const local = runJob(['promote', 'staging'], {
    marker: MARKER,
    origin: { main: 3 },
    env: (c) => ({ ...FORGE_APP, GITHUB_ACTIONS: '', FOLLOWED_COMMIT: behind(c) }),
  });
  assert.equal(local.status, 0, local.log);
  assert.match(local.log, /^main is at [0-9a-f]{7}, not at/m);
  assert.doesNotMatch(local.log, /::notice::/);
});

test('an environment promoted from another environment compares with that environment’s branch', () => {
  const origin = { main: 1, 'env/staging': 2 };
  const same = job(['promote', 'production'], origin, (c) => c['env/staging']?.at(-1) ?? '');
  assert.equal(same.status, 0, same.log);
  assert.deepEqual(same.env, {});
  // A commit of main, which the source does not head.
  const behind = job(['promote', 'production'], origin, (c) => c.main?.at(-1) ?? '');
  assert.equal(behind.status, 0, behind.log);
  assert.deepEqual(behind.env, { PLX_DRY_RUN: 'true' });
  assert.match(behind.log, /env\/staging is at /);
});

test('a step handed no commit fails in one line that names the variable, and promotes nothing', () => {
  const run = runJob(['promote', 'staging'], { marker: MARKER, origin: { main: 1 }, env: FORGE_APP });
  assert.equal(run.status, 2, run.log);
  assert.match(run.log, /FOLLOWED_COMMIT is empty/);
  assert.equal(shown(run.log).length, 1, run.log);
  assert.deepEqual([run.output, run.env], [{}, {}]);
});

test('a source that is not on the remote fails in one line, and promotes nothing', () => {
  const run = job(['promote', 'production'], { main: 1 }, (c) => c.main?.at(-1) ?? '');
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /env\/staging, the source of env\/production, is not on the remote/);
  assert.deepEqual([run.output, run.env], [{}, {}]);
});

test('an environment the repo does not declare fails in one line naming those it does', () => {
  const run = job(['promote', 'demo'], { main: 1 }, (c) => c.main?.at(-1) ?? '');
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /the repo declares no environment `demo`; it declares staging and production/);
  assert.deepEqual([run.output, run.env], [{}, {}]);
});

test('the job promote without an environment, and another job with one, is a mistake in the arguments', () => {
  const none = runJob(['promote'], { env: FORGE_APP });
  assert.equal(none.status, 2, none.log);
  assert.match(none.log, /promote promotes an environment: name it/);
  const other = runJob(['update', 'staging'], { env: FORGE_APP });
  assert.equal(other.status, 2, other.log);
  assert.match(other.log, /an environment is an argument of the job promote, not of update/);
  assert.deepEqual([none.calls, other.calls], [[], []]);
});

/** `plx -y promote staging` in the job's checkout, as the next step of the job runs it: with what setup handed on. */
const promoteStep = (run: ReturnType<typeof runJob>) =>
  spawnSync(process.execPath, [join(import.meta.dirname, '../../../cli/src/bin.ts'), '-y', 'promote', 'staging'], {
    cwd: run.checkout,
    env: { PATH: process.env.PATH, HOME: run.temp, ...run.env },
    encoding: 'utf8',
  });
const stagingOf = (run: ReturnType<typeof runJob>) =>
  execFileSync('git', ['ls-remote', run.origin, 'refs/heads/env/staging'], { encoding: 'utf8' }).trim();

test('the variable the skip hands on is the one plx reads, and plx promote with it leaves the remote unmoved', () => {
  const behind = job(['promote', 'staging'], { main: 3 }, (c) => c.main?.at(-2) ?? '');
  assert.deepEqual(behind.env, { [DRY_RUN_VARIABLE]: 'true' });
  const skipped = promoteStep(behind);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(stagingOf(behind), '', 'env/staging was not created');
  assert.match(skipped.stdout, /^✓ dry run, nothing pushed: env\/staging would be created/);
  // The same step with nothing handed on promotes, so that the test above can fail.
  const head = job(['promote', 'staging'], { main: 3 }, (c) => c.main?.at(-1) ?? '');
  assert.equal(promoteStep(head).status, 0);
  assert.match(stagingOf(head), /^[0-9a-f]{40}\trefs\/heads\/env\/staging$/);
});

test('a followed commit that is not a full SHA is refused in one line, exit 2, and promotes nothing', () => {
  for (const followed of [
    (c: Record<string, string[]>) => (c.main?.at(-1) ?? '').slice(0, 7),
    () => 'main',
    () => ' ',
  ]) {
    const run = job(['promote', 'staging'], { main: 2 }, followed);
    assert.equal(run.status, 2, run.log);
    assert.match(run.log, /FOLLOWED_COMMIT is .* a full commit SHA of 40 hexadecimal characters/);
    assert.equal(shown(run.log).length, 1, run.log);
    assert.deepEqual([run.output, run.env], [{}, {}]);
  }
});
