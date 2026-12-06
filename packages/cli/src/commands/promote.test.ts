import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as lib from '@plexus-ms/lib';
import { Context, realIo } from '@plexus-ms/lib';
import { commit, dir, fixture, git, plx, refs, snapshot } from '../testing/forge.ts';

const ref = (origin: string, branch: string) => git(origin, 'rev-parse', '-q', '--verify', `refs/heads/${branch}`);
const promote = (repo: string, ...args: string[]) => plx('-y', '--json', 'promote', ...args, '-C', repo);

test('promote creates env/<name> on the remote at the head of main when it does not exist', async () => {
  const { repo, origin } = fixture('creates');
  const head = git(origin, 'rev-parse', 'main');
  const { code, stdout } = await promote(repo, 'staging');
  assert.equal(code, 0);
  assert.equal(ref(origin, 'env/staging'), head);
  assert.deepEqual(JSON.parse(stdout), {
    environment: 'staging',
    branch: 'env/staging',
    source: 'main',
    from: null,
    to: head,
    commits: 1,
    outcome: 'created',
  });
});

test('promote fast-forwards env/<name> to the head of its source, and the commits it moves over are counted', async () => {
  const { repo, origin } = fixture('forwards');
  await promote(repo, 'staging');
  const before = ref(origin, 'env/staging');
  commit(repo, 'second');
  const head = commit(repo, 'third');
  git(repo, 'push', '-q', 'origin', 'main');
  const { stdout } = await promote(repo, 'staging');
  assert.equal(ref(origin, 'env/staging'), head);
  assert.deepEqual(JSON.parse(stdout), {
    environment: 'staging',
    branch: 'env/staging',
    source: 'main',
    from: before,
    to: head,
    commits: 2,
    outcome: 'fast-forwarded',
  });
});

test('promote takes the source from the remote: a main that is not pushed is not promoted', async () => {
  const { repo, origin } = fixture('unpushed');
  commit(repo, 'local only');
  await promote(repo, 'staging');
  assert.equal(ref(origin, 'env/staging'), git(origin, 'rev-parse', 'main'));
  assert.notEqual(ref(origin, 'env/staging'), git(repo, 'rev-parse', 'HEAD'));
});

test('promote of an environment whose source is another one moves it to where that one is on the remote', async () => {
  const { repo, origin } = fixture('chain');
  await promote(repo, 'staging');
  commit(repo, 'not yet in staging');
  git(repo, 'push', '-q', 'origin', 'main');
  const { stdout } = await promote(repo, 'production');
  assert.equal(ref(origin, 'env/production'), ref(origin, 'env/staging'));
  assert.equal(JSON.parse(stdout).source, 'env/staging');
  assert.notEqual(ref(origin, 'env/production'), git(origin, 'rev-parse', 'main'));
});

test('promote refuses an environment whose source branch is not on the remote yet, and says to promote that one first', async () => {
  const { repo, origin } = fixture('source-missing');
  const before = refs(origin);
  await assert.rejects(promote(repo, 'production'), /env\/staging.*not on the remote.*promote staging first/s);
  assert.deepEqual(refs(origin), before);
});

test('promote refuses a move that is no fast-forward, and leaves the branch where it is', async () => {
  const { repo, origin } = fixture('diverged');
  await promote(repo, 'staging');
  // Someone put a commit of their own on the environment's branch.
  const other = join(dir, 'diverged-other');
  git(dir, 'clone', '-q', origin, other);
  git(other, 'checkout', '-q', 'env/staging');
  const theirs = commit(other, 'a hotfix on the branch');
  git(other, 'push', '-q', 'origin', 'env/staging');
  commit(repo, 'next');
  git(repo, 'push', '-q', 'origin', 'main');
  const before = refs(origin);
  await assert.rejects(promote(repo, 'staging'), /env\/staging is not an ancestor of main.*fast-forward/s);
  assert.deepEqual(refs(origin), before);
  assert.equal(ref(origin, 'env/staging'), theirs);
});

test('promote of a branch already at its source pushes nothing and says so', async () => {
  const { repo, origin } = fixture('unchanged');
  await promote(repo, 'staging');
  const before = refs(origin);
  const { code, stdout } = await plx('-y', 'promote', 'staging', '-C', repo);
  assert.equal(code, 0);
  assert.deepEqual(refs(origin), before);
  assert.match(stdout, /^✓ env\/staging is at main already/);
  assert.equal(JSON.parse((await promote(repo, 'staging')).stdout).outcome, 'unchanged');
});

test('promote refuses an undeclared name, naming the declared ones', async () => {
  const { repo, origin } = fixture('undeclared');
  const before = refs(origin);
  await assert.rejects(promote(repo, 'qa'), /qa is no declared environment.*staging, production/s);
  await assert.rejects(promote(repo, 'main'), /main is no declared environment/);
  assert.deepEqual(refs(origin), before);
});

test('promote refuses an invalid declaration, and a repo that declares nothing', async () => {
  const invalid = fixture('invalid', '---\nenvironments:\n  staging:\n    promotes_from: develop\n---\n');
  await assert.rejects(promote(invalid.repo, 'staging'), /invalid.*develop/s);
  const none = fixture('none', '---\n---\n');
  await assert.rejects(promote(none.repo, 'staging'), /declares no environment/);
  assert.deepEqual(refs(invalid.origin), [`refs/heads/main ${git(invalid.origin, 'rev-parse', 'main')}`]);
});

test('promote takes the one name and no other argument', async () => {
  const { repo, origin } = fixture('arguments');
  const before = refs(origin);
  await assert.rejects(promote(repo, 'staging', 'production'), /too many arguments/);
  await assert.rejects(promote(repo, 'staging', '--force'), /unknown option '--force'/);
  await assert.rejects(plx('-y', 'promote', '-C', repo), /missing required argument 'name'/);
  assert.deepEqual(refs(origin), before);
});

test('promote changes nothing of the checkout: not its branch, head, branches or files, wherever it stands and however dirty', async () => {
  const { repo, origin } = fixture('checkout');
  git(repo, 'checkout', '-q', '-b', 'topic');
  commit(repo, 'topic work');
  writeFileSync(join(repo, 'notes.txt'), 'edited, not committed\n');
  writeFileSync(join(repo, 'untracked.txt'), 'x\n');
  const before = snapshot(repo);
  await promote(repo, 'staging');
  assert.deepEqual(snapshot(repo), before);
  assert.equal(ref(origin, 'env/staging'), git(origin, 'rev-parse', 'main'));
});

test('promote asks before it pushes, and off a terminal without --yes it is an error that pushes nothing', async () => {
  const { repo, origin } = fixture('asks');
  const before = refs(origin);
  await assert.rejects(plx('promote', 'staging', '-C', repo), /cannot ask .* without a terminal; pass --yes/);
  assert.deepEqual(refs(origin), before);
});

test('promote --dry-run prints what it would push and pushes nothing', async () => {
  const { repo, origin } = fixture('dry');
  const before = refs(origin);
  const { code, stderr } = await plx('--dry-run', 'promote', 'staging', '-C', repo);
  assert.equal(code, 0);
  assert.match(stderr, /\[dry-run\] \$ \(cd .*git push --no-verify origin [0-9a-f]{40}:refs\/heads\/env\/staging/);
  assert.deepEqual(refs(origin), before);
});

test('promote --quiet narrates nothing and --json prints the result alone', async () => {
  const { repo } = fixture('quiet');
  const { stdout, stderr } = await plx('-y', '-q', '--json', 'promote', 'staging', '-C', repo);
  assert.equal(stderr, '');
  assert.equal(JSON.parse(stdout).outcome, 'created');
});

test('promote pushes nothing when the answer to the question is no, and asks it once, naming the branch', async () => {
  const { repo, origin } = fixture('declined');
  const asked: string[] = [];
  const ctx = new Context({ quiet: true }, { ...realIo(), prompt: async (question) => (asked.push(question), false) });
  const before = refs(origin);
  await assert.rejects(lib.promote(ctx, repo, 'staging'), /aborted; nothing was pushed/);
  assert.deepEqual(asked, ['push env/staging?']);
  assert.deepEqual(refs(origin), before);
});
