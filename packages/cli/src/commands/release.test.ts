import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as lib from '@plexus-ms/lib';
import { commit, dir, fixture, ghCalls, git, plx, refs, snapshot, tag, tags } from '../testing/forge.ts';

const release = (repo: string, ...args: string[]) => plx('-y', '--json', 'release', ...args, '-C', repo);
const names = (origin: string) => tags(origin).map((t) => t.split(' ')[0]);

/** A repo whose main holds the commits `subjects`, each pushed, the first one tagged `version`. */
function released(name: string, version: string, ...subjects: string[]) {
  const f = fixture(name);
  tag(f.repo, version);
  for (const subject of subjects) commit(f.repo, subject);
  git(f.repo, 'push', '-q', 'origin', 'main');
  ghCalls();
  return f;
}

test('release of a repo without tags is 0.1.0: it tags origin/main, pushes the tag and creates the release', async () => {
  const { repo, origin } = fixture('first');
  const head = git(origin, 'rev-parse', 'main');
  const { code, stdout } = await release(repo);
  assert.equal(code, 0);
  assert.deepEqual(tags(origin), [`0.1.0 ${head}`]);
  assert.deepEqual(JSON.parse(stdout), {
    version: '0.1.0',
    previous: null,
    commit: head,
    commits: 1,
    url: 'https://example.com/acme/shop/releases/tag/0.1.0',
  });
  const calls = ghCalls();
  assert.deepEqual(calls[0], ['auth', 'status']);
  assert.deepEqual(calls[1]?.slice(0, 5), ['release', 'create', '0.1.0', '--verify-tag', '--title']);
  assert.equal(calls.length, 2);
});

test('the first release is 0.1.0 whichever step is given', async () => {
  for (const step of ['major', 'minor', 'patch']) {
    const { repo, origin } = fixture(`first-${step}`);
    await release(repo, step);
    assert.deepEqual(names(origin), ['0.1.0'], step);
  }
});

test('release bumps the version of origin/main by the step, minor by default', async () => {
  for (const [step, next] of [
    [undefined, '1.3.0'],
    ['patch', '1.2.4'],
    ['minor', '1.3.0'],
    ['major', '2.0.0'],
  ] as const) {
    const { repo, origin } = released(`step-${step}`, '1.2.3', 'a change');
    const head = git(origin, 'rev-parse', 'main');
    const { stdout } = await release(repo, ...(step ? [step] : []));
    assert.deepEqual(
      tags(origin).filter((t) => t.startsWith(next)),
      [`${next} ${head}`],
      `${step}`,
    );
    assert.equal(JSON.parse(stdout).previous, '1.2.3');
  }
});

test('release counts the plain tags only: changeset tags and tags of other forms are ignored', async () => {
  const { repo, origin } = released('changesets', '1.2.3', 'a change');
  tag(repo, '@acme/lib@9.9.9');
  tag(repo, 'v7.0.0');
  tag(repo, '1.2.3-rc.1');
  await release(repo, 'patch');
  assert.ok(names(origin).includes('1.2.4'), names(origin).join());
});

test('release goes by the highest version reachable from origin/main, not by the newest tag', async () => {
  const { repo, origin } = released('reachable', '1.2.3', 'a change');
  // 3.0.0 is on a side branch that main does not hold.
  git(repo, 'checkout', '-q', '-b', 'side');
  commit(repo, 'on the side');
  tag(repo, '3.0.0');
  git(repo, 'checkout', '-q', 'main');
  await release(repo);
  assert.ok(names(origin).includes('1.3.0'));
});

test('the release lists the subjects since the previous tag, oldest first, each a code span', async () => {
  const { repo } = released('notes', '1.0.0', 'fix: the first', 'feat: use `@acme/ui` #12');
  await release(repo);
  const [, create] = ghCalls();
  const notes = create?.[create.indexOf('--notes') + 1] ?? '';
  assert.match(notes, /commits since 1\.0\.0/);
  assert.deepEqual(
    notes.split('\n').filter((l) => l.startsWith('- ')),
    ['- `fix: the first`', '- ``feat: use `@acme/ui` #12``'],
  );
  assert.deepEqual(create?.slice(0, 5), ['release', 'create', '1.1.0', '--verify-tag', '--title']);
  assert.ok(!create?.some((a) => /immutable|draft|prerelease/.test(a)), 'a normal release');
});

test('release refuses where nothing is new since the last tag, and pushes and creates nothing', async () => {
  const { repo, origin } = released('nothing', '1.0.0');
  const before = [refs(origin), tags(origin)];
  await assert.rejects(release(repo), /nothing to release: origin\/main is at 1\.0\.0 already/);
  assert.deepEqual([refs(origin), tags(origin)], before);
  assert.deepEqual(
    ghCalls().filter((c) => c[1] === 'create'),
    [],
  );
});

test('release refuses a version whose tag exists already, on a commit main does not hold', async () => {
  const { repo, origin } = released('exists', '1.0.0', 'a change');
  git(repo, 'checkout', '-q', '-b', 'side');
  commit(repo, 'on the side');
  tag(repo, '1.1.0');
  git(repo, 'checkout', '-q', 'main');
  const before = tags(origin);
  await assert.rejects(release(repo), /1\.1\.0 exists already/);
  assert.deepEqual(tags(origin), before);
});

test('release works from origin/main, not from the checkout: behind it, on another branch, dirty, with a main of its own', async () => {
  const { repo, origin } = released('behind', '1.0.0', 'on the remote');
  // The checkout is one commit behind, on a topic branch with work and an unpushed local main.
  git(repo, 'checkout', '-q', '-b', 'topic', 'HEAD~1');
  commit(repo, 'topic work');
  writeFileSync(join(repo, 'notes.txt'), 'dirty\n');
  const head = git(origin, 'rev-parse', 'main');
  const before = snapshot(repo);
  await release(repo);
  assert.deepEqual(
    tags(origin).filter((t) => t.startsWith('1.1.0')),
    [`1.1.0 ${head}`],
  );
  assert.deepEqual(snapshot(repo), before);
});

test('release sees a tag that is on the remote and not yet in the checkout', async () => {
  const { origin } = released('unfetched', '1.0.0', 'a change');
  const other = join(dir, 'unfetched-other');
  git(dir, 'clone', '-q', origin, other);
  git(other, 'checkout', '-q', '--detach', 'main');
  // Remove the tags the clone got, as a checkout that never fetched them.
  for (const t of git(other, 'tag', '--list').split('\n').filter(Boolean)) git(other, 'tag', '-d', t);
  await release(other);
  assert.ok(names(origin).includes('1.1.0'));
});

test('release moves no branch, touches no file, and makes no tag of its own in the checkout', async () => {
  const { repo, origin } = released('inert', '1.0.0', 'a change');
  const before = [snapshot(repo), refs(origin).filter((r) => r.startsWith('refs/heads'))];
  await release(repo);
  assert.deepEqual(snapshot(repo), before[0]);
  assert.deepEqual(
    refs(origin).filter((r) => r.startsWith('refs/heads')),
    before[1],
  );
  assert.ok(!git(repo, 'tag', '--list').split('\n').includes('1.1.0'));
});

test('release refuses a step that is none of major, minor and patch, and any other argument', async () => {
  const { repo, origin } = released('steps', '1.0.0', 'a change');
  const before = tags(origin);
  await assert.rejects(release(repo, 'huge'), /'huge' is invalid for argument 'step'/);
  await assert.rejects(release(repo, 'patch', 'minor'), /too many arguments/);
  assert.deepEqual(tags(origin), before);
});

test('release asks before it pushes: off a terminal without --yes it is an error that pushes nothing', async () => {
  const { repo, origin } = released('asks', '1.0.0', 'a change');
  const before = tags(origin);
  await assert.rejects(plx('release', '-C', repo), /cannot ask .* without a terminal; pass --yes/);
  assert.deepEqual(tags(origin), before);
  assert.deepEqual(
    ghCalls().filter((c) => c[1] === 'create'),
    [],
  );
});

test('release --dry-run says what it would do and does none of it', async () => {
  const { repo, origin } = released('dry', '1.0.0', 'a change');
  const before = tags(origin);
  const { code, stderr } = await plx('--dry-run', 'release', '-C', repo);
  assert.equal(code, 0);
  assert.match(stderr, /\[dry-run\] \$ \(cd .*git push --no-verify origin [0-9a-f]{40}:refs\/tags\/1\.1\.0/);
  assert.match(stderr, /\[dry-run\] \$ \(cd .*gh release create 1\.1\.0 --verify-tag/);
  assert.deepEqual(tags(origin), before);
  assert.deepEqual(
    ghCalls().filter((c) => c[1] === 'create'),
    [],
  );
});

test('release is refused before it pushes where gh is not logged in', async () => {
  const { repo, origin } = released('logged-out', '1.0.0', 'a change');
  const before = tags(origin);
  process.env.FAKE_GH_LOGGED_OUT = '1';
  try {
    await assert.rejects(release(repo), /gh is not logged in/);
  } finally {
    delete process.env.FAKE_GH_LOGGED_OUT;
  }
  assert.deepEqual(tags(origin), before);
});

test('a release that gh refuses leaves the pushed tag and names the command that finishes it', async () => {
  const { repo, origin } = released('refused', '1.0.0', 'a change');
  process.env.FAKE_GH_REFUSE = '1';
  try {
    await assert.rejects(release(repo), /tag 1\.1\.0 is pushed.*gh release create 1\.1\.0 --verify-tag/s);
  } finally {
    delete process.env.FAKE_GH_REFUSE;
  }
  assert.ok(names(origin).includes('1.1.0'));
});

test('release refuses a shallow clone, which cannot see the tags', async () => {
  const { origin } = released('shallow', '1.0.0', 'a change');
  const clone = join(dir, 'shallow-clone');
  git(dir, 'clone', '-q', '--depth', '1', `file://${origin}`, clone);
  const before = tags(origin);
  await assert.rejects(release(clone), /shallow clone/);
  assert.deepEqual(tags(origin), before);
});

test('release --quiet narrates nothing, and --json prints the result alone', async () => {
  const { repo } = released('quiet', '1.0.0', 'a change');
  const { stdout, stderr } = await plx('-y', '-q', '--json', 'release', '-C', repo);
  assert.equal(stderr, '');
  assert.equal(JSON.parse(stdout).version, '1.1.0');
});

test('release pushes and creates nothing when the answer to the question is no, and asks it once, naming the version', async () => {
  const { repo, origin } = released('declined', '1.0.0', 'a change');
  const asked: string[] = [];
  const ctx = new lib.Context(
    { quiet: true },
    { ...lib.realIo(), prompt: async (question) => (asked.push(question), false) },
  );
  const before = tags(origin);
  await assert.rejects(lib.release(ctx, repo, 'minor'), /aborted; nothing was pushed/);
  assert.deepEqual(asked, ['tag origin/main as 1.1.0, push the tag and create its release?']);
  assert.deepEqual(tags(origin), before);
  assert.deepEqual(
    ghCalls().filter((c) => c[1] === 'create'),
    [],
  );
});
