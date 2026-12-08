import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { commitVersion } from './commitVersion.ts';
import { Context } from './context.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ctx = new Context({});

/** git in `cwd`, unsigned and with an identity of its own, whatever the machine's configuration says. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();

/** A repo whose main holds `n` commits, the first commit's subject `1`; the commits, oldest first. */
function repo(n: number): { root: string; commits: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'plx-commit-version-'));
  dirs.push(root);
  git(root, 'init', '-q', '-b', 'main');
  const commits: string[] = [];
  for (let i = 1; i <= n; i++) {
    writeFileSync(join(root, 'file'), `${i}\n`);
    git(root, 'add', 'file');
    git(root, 'commit', '-q', '-m', String(i));
    commits.push(git(root, 'rev-parse', 'HEAD'));
  }
  return { root, commits };
}

test('a commit no X.Y.Z tag is reachable from has the version 0.0.0', async () => {
  const { root } = repo(2);
  assert.equal(await commitVersion(ctx, root), '0.0.0');
});

test('a commit after a tag carries that tag’s version', async () => {
  const { root, commits } = repo(3);
  git(root, 'tag', '0.1.0', commits[0] as string);
  assert.equal(await commitVersion(ctx, root), '0.1.0');
});

test('of several tags, on one commit or on several, the highest by number wins, annotated or not', async () => {
  const { root, commits } = repo(3);
  git(root, 'tag', '0.9.0', commits[0] as string);
  git(root, 'tag', '-a', '-m', 'the tenth', '0.10.0', commits[1] as string);
  git(root, 'tag', '0.2.0', commits[1] as string);
  git(root, 'tag', '0.3.0', commits[2] as string);
  assert.equal(await commitVersion(ctx, root), '0.10.0');
});

test('a higher tag on a commit that is not reachable from it does not count', async () => {
  const { root, commits } = repo(2);
  git(root, 'tag', '1.0.0', commits[0] as string);
  git(root, 'switch', '-q', '-c', 'aside');
  writeFileSync(join(root, 'file'), 'aside\n');
  git(root, 'commit', '-q', '-am', 'aside');
  git(root, 'tag', '2.0.0');
  git(root, 'switch', '-q', 'main');
  assert.equal(await commitVersion(ctx, root), '1.0.0');
});

test('the highest tag wins for numbers of any length, beyond what a floating-point number holds exactly', async () => {
  for (const [lower, higher] of [
    ['9007199254740992.0.0', '9007199254740993.0.0'],
    ['99999999999999999998.0.0', '99999999999999999999.0.0'],
    ['1.9007199254740992.0', '1.9007199254740993.0'],
  ]) {
    // The higher on the older commit, so that git's order of the tags does not decide.
    const { root, commits } = repo(2);
    git(root, 'tag', higher as string, commits[0] as string);
    git(root, 'tag', lower as string, commits[1] as string);
    assert.equal(await commitVersion(ctx, root), higher);
  }
});

test('a full clone without its tags is not told apart, and answers 0.0.0', async () => {
  const { root } = repo(1);
  git(root, 'tag', '1.0.0');
  const clone = mkdtempSync(join(tmpdir(), 'plx-commit-version-'));
  dirs.push(clone);
  git(clone, 'clone', '-q', '--no-tags', `file://${root}`, 'tagless');
  assert.equal(await commitVersion(ctx, join(clone, 'tagless')), '0.0.0');
});

test('tags of another form are ignored: changeset tags, a v prefix, a pre-release, leading zeros', async () => {
  const { root } = repo(1);
  for (const tag of ['@acme/shop@3.0.0', 'shop@3.0.0', 'v3.0.0', '3.0.0-rc.1', '03.0.0', '3.0', 'latest'])
    git(root, 'tag', tag);
  assert.equal(await commitVersion(ctx, root), '0.0.0');
  git(root, 'tag', '0.4.0');
  assert.equal(await commitVersion(ctx, root), '0.4.0');
});

test('the version of another commit than HEAD, named as git names it', async () => {
  const { root, commits } = repo(3);
  git(root, 'tag', '0.1.0', commits[0] as string);
  git(root, 'tag', '0.2.0', commits[2] as string);
  assert.equal(await commitVersion(ctx, root, 'HEAD~1'), '0.1.0');
  assert.equal(await commitVersion(ctx, root, 'main'), '0.2.0');
});

test('a shallow clone, which cannot see what is reachable, is refused, told to fetch the whole history, and told that a clone without tags answers 0.0.0', async () => {
  const { root, commits } = repo(3);
  git(root, 'tag', '0.1.0', commits[0] as string);
  const clone = mkdtempSync(join(tmpdir(), 'plx-commit-version-'));
  dirs.push(clone);
  git(clone, 'clone', '-q', '--depth', '1', `file://${root}`, 'shallow');
  await assert.rejects(
    commitVersion(ctx, join(clone, 'shallow')),
    /shallow.*whole history.*without its tags answers 0\.0\.0/s,
  );
});

test('given the tags to count, a tag that is not among them is ignored, though reachable and higher', async () => {
  const { root, commits } = repo(3);
  git(root, 'tag', '1.0.0', commits[0] as string);
  git(root, 'tag', '5.0.0', commits[1] as string);
  assert.equal(await commitVersion(ctx, root, 'HEAD', new Set(['1.0.0'])), '1.0.0');
  assert.equal(await commitVersion(ctx, root, 'HEAD', new Set()), '0.0.0');
  assert.equal(await commitVersion(ctx, root), '5.0.0', 'every tag without the option');
});
