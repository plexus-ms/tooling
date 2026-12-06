import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as lib from '@plexus-ms/lib';
import {
  commit,
  dir,
  fixture,
  ghCalls,
  ghReleased,
  ghStdin,
  git,
  plx,
  refs,
  snapshot,
  tag,
  tags,
} from '../testing/forge.ts';

const release = (repo: string, ...args: string[]) => plx('-y', '--json', 'release', ...args, '-C', repo);
const names = (origin: string) => tags(origin).map((t) => t.split(' ')[0]);

/** A repo whose main holds the commits `subjects`, each pushed, the first one tagged `version`. */
function released(name: string, version: string, ...subjects: string[]) {
  const f = fixture(name);
  tag(f.repo, version);
  ghReleased(version);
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
    finished: false,
  });
  const calls = ghCalls();
  assert.deepEqual(calls[0], ['auth', 'status']);
  assert.deepEqual(calls[1]?.slice(0, 2), ['repo', 'view']);
  assert.deepEqual(calls[2], ['release', 'create', '0.1.0', '--verify-tag', '--title', '0.1.0', '--notes-file', '-']);
  assert.equal(calls.length, 3);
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
  const create = ghCalls().find((c) => c[1] === 'create');
  const notes = ghStdin();
  assert.match(notes, /commits since 1\.0\.0/);
  assert.deepEqual(
    notes.split('\n').filter((l) => l.startsWith('- ')),
    ['- `fix: the first`', '- ``feat: use `@acme/ui` #12``'],
  );
  assert.deepEqual(create?.slice(0, 5), ['release', 'create', '1.1.0', '--verify-tag', '--title']);
  assert.ok(!create?.some((a) => /immutable|draft|prerelease|--notes$/.test(a)), 'a normal release, notes on stdin');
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

/** `plx release`, with the stand-in `gh` refusing to create a release. */
async function refused(repo: string, ...args: string[]) {
  process.env.FAKE_GH_REFUSE = '1';
  try {
    return await release(repo, ...args).then(
      () => assert.fail('the release was refused'),
      (error: Error) => error,
    );
  } finally {
    delete process.env.FAKE_GH_REFUSE;
  }
}

test('a release that gh refuses leaves the pushed tag and says to run plx release again, with no command to assemble', async () => {
  const { repo, origin } = released('refused', '1.0.0', 'a change');
  const error = await refused(repo);
  assert.match(error.message, /the tag 1\.1\.0 is pushed and its release is not \(refused\); run plx release again/);
  assert.doesNotMatch(error.message, /gh release create|git log/);
  assert.ok(names(origin).includes('1.1.0'));
});

test('plx release run again after a refused release creates the release of the pushed tag with the notes of the first run, and tags nothing', async () => {
  const { repo, origin } = released('finish', '1.0.0', 'fix: one @acme/ui', 'feat: two');
  await refused(repo);
  const notes = ghStdin();
  const before = [tags(origin), refs(origin)];
  ghCalls();
  const { code, stdout, stderr } = await release(repo, 'major');
  assert.equal(code, 0);
  assert.match(stderr, /the tag 1\.1\.0 has no release yet/);
  assert.match(stderr, /the tag exists on the remote and was not made by this run/);
  assert.match(stderr, /the step is not used/);
  assert.deepEqual(JSON.parse(stdout), {
    version: '1.1.0',
    previous: '1.0.0',
    commit: git(origin, 'rev-parse', 'main'),
    commits: 2,
    url: 'https://example.com/acme/shop/releases/tag/1.1.0',
    finished: true,
  });
  assert.equal(ghStdin(), notes, 'the notes of the first run');
  assert.match(notes, /- `fix: one @acme\/ui`/);
  assert.deepEqual([tags(origin), refs(origin)], before, 'nothing pushed, whatever the step');
  const create = ghCalls().filter((c) => c[1] === 'create');
  assert.deepEqual(
    create.map((c) => c[2]),
    ['1.1.0'],
  );
});

test('plx release run again once the release exists says there is nothing to release', async () => {
  const { repo, origin } = released('finished', '1.0.0', 'a change');
  await release(repo);
  const before = tags(origin);
  ghCalls();
  await assert.rejects(release(repo), /nothing to release: origin\/main is at 1\.1\.0 already/);
  assert.deepEqual(tags(origin), before);
  assert.deepEqual(
    ghCalls().filter((c) => c[1] === 'create'),
    [],
  );
});

test('the first release that gh refused is finished by a run again, with the first release’s notes', async () => {
  const { repo, origin } = fixture('finish-first');
  commit(repo, 'a second commit');
  git(repo, 'push', '-q', 'origin', 'main');
  await refused(repo);
  assert.deepEqual(names(origin), ['0.1.0']);
  const { code, stdout } = await release(repo);
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).version, '0.1.0');
  assert.equal(JSON.parse(stdout).previous, null);
  assert.match(ghStdin(), /^The first release\.$/);
  assert.deepEqual(names(origin), ['0.1.0']);
});

test('where gh is asked to finish a release and declines the question, nothing is created', async () => {
  const { repo } = released('finish-declined', '1.0.0', 'a change');
  await refused(repo);
  const asked: string[] = [];
  const ctx = new lib.Context(
    { quiet: true },
    {
      ...lib.realIo(),
      prompt: async (question) => {
        asked.push(question);
        return false;
      },
    },
  );
  ghCalls();
  await assert.rejects(lib.release(ctx, repo, 'minor'), /aborted; nothing was created/);
  assert.deepEqual(asked, ['create the release of 1.1.0?']);
  assert.deepEqual(
    ghCalls().filter((c) => c[1] === 'create'),
    [],
  );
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
    {
      ...lib.realIo(),
      prompt: async (question) => {
        asked.push(question);
        return false;
      },
    },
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

test('the notes of a release reach gh on its standard input, whatever their length: 3000 subjects of 100 bytes pass', async () => {
  const { repo, origin } = released('long', '1.0.0');
  const subject = (i: number) => `${String(i).padStart(4, '0')} ${'x'.repeat(100)}`;
  const input = Array.from(
    { length: 3000 },
    (_, i) =>
      `commit refs/heads/main\ncommitter t <t@example.org> ${1700000000 + i} +0000\ndata ${subject(i).length}\n${subject(i)}\n${i === 0 ? `from ${git(repo, 'rev-parse', 'HEAD')}\n` : ''}`,
  ).join('\n');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input });
  git(repo, 'push', '-q', 'origin', 'main');
  ghCalls();
  const { code, stderr } = await release(repo);
  assert.equal(code, 0);
  assert.ok(stderr.split('\n').length < 60, 'the narration shows some of the subjects and counts the rest');
  assert.match(stderr, /and 2980 more/);
  const notes = ghStdin();
  assert.ok(notes.length > 300_000, `${notes.length} bytes`);
  assert.ok(notes.includes(subject(2999)));
  const create = ghCalls().find((c) => c[1] === 'create');
  assert.ok(
    create?.every((a) => a.length < 100),
    'no argument holds the notes',
  );
  assert.ok(names(origin).includes('1.1.0'));
});

test('the first release lists no commit: its notes say that it is the first release', async () => {
  const { repo } = fixture('first-notes');
  commit(repo, 'a second commit');
  git(repo, 'push', '-q', 'origin', 'main');
  await release(repo);
  const notes = ghStdin();
  assert.match(notes, /first release/i);
  assert.doesNotMatch(notes, /a second commit|born/);
});

test('a tag that only the checkout has does not count for the version, nor is it named in the notes', async () => {
  const { repo, origin } = released('local-tag', '1.0.0', 'a change');
  git(repo, 'tag', '5.0.0');
  await release(repo);
  assert.deepEqual(
    names(origin).filter((n) => /^[0-9]/.test(n)),
    ['1.0.0', '1.1.0'],
  );
  assert.match(ghStdin(), /since 1\.0\.0/);
});

test('release is refused before anything is pushed where gh cannot reach the repository, though it is signed in', async () => {
  const { repo, origin } = released('no-repo', '1.0.0', 'a change');
  const before = tags(origin);
  process.env.FAKE_GH_NOREPO = '1';
  try {
    await assert.rejects(release(repo), /gh cannot reach this repository.*none of the git remotes/s);
  } finally {
    delete process.env.FAKE_GH_NOREPO;
  }
  assert.deepEqual(tags(origin), before);
  assert.deepEqual(
    ghCalls().filter((c) => c[1] === 'create'),
    [],
  );
});

test('a fetch that git refuses shows git’s own message: a local tag that differs from the remote’s', async () => {
  const { repo, origin } = released('clobber', '1.0.0', 'a change');
  git(repo, 'tag', '-f', '1.0.0', 'HEAD');
  const before = tags(origin);
  await assert.rejects(release(repo), /would clobber existing tag|rejected/);
  assert.deepEqual(tags(origin), before);
});

test('release in a subdirectory of the repo works from the repo’s root, and outside a repo refuses', async () => {
  const { repo, origin } = released('subdirectory', '1.0.0', 'a change');
  mkdirSync(join(repo, 'packages'), { recursive: true });
  assert.equal((await release(join(repo, 'packages'))).code, 0);
  assert.ok(names(origin).includes('1.1.0'));
  const outside = join(dir, 'release-outside');
  mkdirSync(outside);
  await assert.rejects(release(outside), /is not inside a git repository/);
});

test('release in a clone that fetches another branch than main still tags the remote’s main', async () => {
  const { repo, origin } = released('other-branch', '1.0.0', 'a change');
  git(repo, 'push', '-q', 'origin', 'main:refs/heads/side');
  const clone = join(dir, 'other-branch-clone');
  git(dir, 'clone', '-q', '--single-branch', '--branch', 'side', `file://${origin}`, clone);
  const head = git(origin, 'rev-parse', 'main');
  await release(clone);
  assert.deepEqual(
    tags(origin).filter((t) => t.startsWith('1.1.0')),
    [`1.1.0 ${head}`],
  );
});

test('a run that only finishes a release says so in its result line, and not that it tagged', async () => {
  const { repo } = released('finish-line', '1.0.0', 'a change');
  await refused(repo);
  const { stdout } = await plx('-y', 'release', '-C', repo);
  assert.match(stdout, /^✓ 1\.1\.0 released on [0-9a-f]{7} \(1 commit since 1\.0\.0\): https:/);
  assert.doesNotMatch(stdout, /tagged/);
});

test('a run whose gh release view fails for any reason but "release not found" stops with gh’s words and creates nothing', async () => {
  const { repo, origin } = released('view-fails', '1.0.0', 'a change');
  await refused(repo);
  const before = tags(origin);
  ghCalls();
  process.env.FAKE_GH_VIEW_FAIL = '1';
  try {
    await assert.rejects(release(repo), /gh release view 1\.1\.0 failed: error connecting to api\.github\.com/);
  } finally {
    delete process.env.FAKE_GH_VIEW_FAIL;
  }
  assert.deepEqual(tags(origin), before);
  assert.deepEqual(
    ghCalls().filter((c) => c[1] === 'create'),
    [],
  );
});
