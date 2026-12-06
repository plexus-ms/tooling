import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findRepos } from './consumers.ts';
import { Context } from './context.ts';
import type { Directory } from './model.ts';
import { fakeIo } from './testing/fakeIo.ts';

const dir = (path: string, facets: Partial<Directory> = {}, children: Directory[] = []): Directory => ({
  name: path.split('/').pop() ?? path,
  path,
  children,
  ...facets,
});
const marker = () => ({ declaration: { deviations: [], body: '' } });

test('findRepos takes a repo by a root marker that names a version or lists templates, or by an answers file beside its marker', async () => {
  const git = { branch: 'develop', dirty: false };
  const config = (keys: Record<string, unknown>) => ({ config: { deviations: [], answers: {}, ...keys } });
  const root = dir('/w', {}, [
    dir('/w/versioned', { git, ...marker(), ...config({ version: '0.2.0' }) }),
    dir('/w/unversioned', { git, ...marker(), ...config({ templates: ['repo-turbo'] }) }),
    dir('/w/uncrossed', { git, ...marker(), uncrossed: true }),
    dir('/w/answers-only', { git, uncrossed: true }),
    dir('/w/plain', { git, ...marker(), ...config({}) }),
  ]);
  const ctx = new Context(
    { quiet: true },
    fakeIo({}, (cwd) => `git@example.org:acme/${cwd.split('/').pop()}.git`),
  );
  const repos = await findRepos(ctx, root);
  assert.deepEqual(
    repos.map((r) => r.rel),
    ['versioned', 'unversioned', 'uncrossed'],
    'a repo with templates and no version is found, for update to refuse it by name, and one that has not crossed over, for update to refuse it with the runbook',
  );
});

/** A workspace of one marked repo `name` per kind, with what `git` answers about its origin's default branch. */
const kinds: Record<string, string[]> = {
  shop: ['repo-turbo'],
  platform: ['repo-operations'],
};
async function consumersWith(
  git: (args: string[]) => string | undefined,
  facets: Partial<Directory> = {},
  names = Object.keys(kinds),
) {
  const repos = names.map((name) =>
    dir(`/w/${name}`, {
      git: { branch: 'checked-out', dirty: false },
      ...marker(),
      config: { version: '0.2.0', templates: kinds[name] ?? [], deviations: [], answers: {} },
      ...facets,
    }),
  );
  const ctx = new Context(
    { quiet: true },
    fakeIo({}, (_cwd, args) => (args[0] === 'remote' ? 'git@example.com:acme/x.git' : git(args))),
  );
  return findRepos(ctx, dir('/w', {}, repos));
}

const says = (branch: string) => `ref: refs/heads/${branch}\tHEAD\n0123456789abcdef\tHEAD\n`;

test('a version lands on the default branch origin says, in an app repo and an operations repo alike, whatever the checkout records', async () => {
  const calls: string[][] = [];
  const repos = await consumersWith((args) => {
    calls.push(args);
    if (args[0] === 'ls-remote') return says('trunk');
    return args[0] === 'symbolic-ref' ? 'origin/develop' : undefined;
  });
  assert.deepEqual(
    repos.map((r) => [r.rel, r.branch, r.skipped]),
    [
      ['shop', 'trunk', undefined],
      ['platform', 'trunk', undefined],
    ],
    'a clone made while develop was the default does not land on develop',
  );
  assert.ok(!calls.some((c) => c[0] === 'symbolic-ref'), 'the checkout’s record is not read');
});

test('a package repo lands on its origin’s default branch too, and a branch name with a slash is read whole', async () => {
  const repos = await consumersWith(
    (args) => (args[0] === 'ls-remote' ? says('release/1') : undefined),
    { config: { version: '0.2.0', templates: ['repo-turbo'], deviations: [], answers: { publishes_packages: true } } },
    ['shop'],
  );
  assert.deepEqual([repos[0]?.branch, repos[0]?.skipped], ['release/1', undefined]);
});

test('an origin that does not answer skips the repo, saying so and what helps, and none is guessed', async () => {
  const repos = await consumersWith(() => undefined, {}, ['shop']);
  assert.equal(repos[0]?.branch, 'checked-out', 'the branch it is on is no answer');
  assert.match(repos[0]?.skipped ?? '', /origin did not answer/);
  assert.match(repos[0]?.skipped ?? '', /check the access/);
  assert.doesNotMatch(repos[0]?.skipped ?? '', /set-head/);
});

test('an origin whose HEAD names no existing branch skips the repo, saying so and what helps', async () => {
  const repos = await consumersWith((args) => (args[0] === 'ls-remote' ? '' : undefined), {}, ['shop']);
  assert.match(repos[0]?.skipped ?? '', /HEAD names no existing branch/);
  assert.match(repos[0]?.skipped ?? '', /set the default branch on the forge/);
});

test('a repo that has not crossed over is taken on the branch its checkout is on, and origin is not asked', async () => {
  const repos = await consumersWith(
    () => {
      throw new Error('asked');
    },
    { uncrossed: true, config: undefined },
    ['shop'],
  );
  assert.deepEqual([repos[0]?.branch, repos[0]?.skipped], ['checked-out', undefined]);
});
