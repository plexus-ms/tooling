import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectedBranch, findRepos } from './consumers.ts';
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

test('expectedBranch follows what the markers say the repo is, and the answers for a package repo', () => {
  const config = (templates: string[], answers: Record<string, unknown> = {}) => ({
    config: { version: '0.2.0', templates, deviations: [], answers },
  });
  assert.equal(expectedBranch(dir('/o', { ...config(['repo-operations']), ...marker() })), 'main');
  assert.equal(expectedBranch(dir('/w', { ...config(['repo-turbo']), ...marker() })), 'develop');
  assert.equal(
    expectedBranch(dir('/l', { ...config(['repo-turbo'], { publishes_packages: true }), ...marker() })),
    'main',
    'a package repo, by the answer in its marker',
  );
  assert.equal(expectedBranch(dir('/x', config(['repo-operations']))), undefined, 'no marker');
  assert.equal(
    expectedBranch(dir('/y', { ...marker(), uncrossed: true })),
    undefined,
    'not crossed over: the checkout’s',
  );
});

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
