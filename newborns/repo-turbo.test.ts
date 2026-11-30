// A newborn repo of the Turborepo template, born as a repo is with updates
// beside its template, passes its own `verify`, in each shape that changes
// what is generated: an app repo, a package repo, each also with the tenant's
// private packages, and an app repo also with display versions. In an app repo a verb scopes to an app or a package by name, with
// what it depends on, and refuses an unknown one. A package repo also has what
// a release needs: a workspace package with a pending changeset passes
// `verify`, scoped to it by name, and `changeset version` takes the changeset
// in, with a changelog that `verify` then accepts. Created by `plx new`; it needs
// the network (`mise install`, `pnpm add`).
//
//   mise run newborn          # every template
//   KEEP=1 mise run newborn   # leave the newborns in place and say where
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { born, close, mise, open, put, sh, verify } from './helpers.ts';

let here = '';
before(async () => {
  here = await open('repo-turbo');
});
after(close);

const newborn = (name: string, answers: Record<string, string> = {}) =>
  born(join(here, name), ['repo-turbo', 'updates'], { tenant: 'acme', ...answers });

const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');

/** The lockfile predates workspace packages added to a newborn; a frozen install (CI=true) would refuse it. */
const relock = (dir: string) => sh('mise', ['exec', '--', 'pnpm', 'install', '--lockfile-only'], dir);

describe('an app repo', () => {
  let dir = '';
  before(async () => {
    dir = await newborn('app');
  });

  test('passes its own verify, and has no display versions unasked', async () => {
    await verify(dir, 'app');
    assert.doesNotMatch(read(dir, '.github/workflows/on_push.yml'), /display-versions|contents: write/);
    assert.doesNotMatch(read(dir, 'PLEXUS.md'), /^major:/m);
  });

  test('scopes a verb to an app or a package by name, with what it depends on', async () => {
    put(dir, {
      'apps/demo-app/package.json': {
        name: 'demo-app',
        version: '0.0.0',
        private: true,
        scripts: { test: 'echo tested apps/demo-app' },
        dependencies: { 'demo-lib': 'workspace:*' },
      },
      'packages/demo-lib/package.json': {
        name: 'demo-lib',
        version: '0.0.0',
        private: true,
        scripts: { test: 'echo tested packages/demo-lib' },
      },
    });
    await relock(dir);
    const app = await mise(dir, 'test', 'demo-app');
    assert.ok(app.ok, app.output);
    assert.match(app.output, /tested apps\/demo-app/);
    assert.match(app.output, /tested packages\/demo-lib/, 'the dependency is tested with the app');
    const lib = await mise(dir, 'test', 'demo-lib');
    assert.ok(lib.ok, lib.output);
    assert.match(lib.output, /tested packages\/demo-lib/);
    assert.doesNotMatch(lib.output, /tested apps\/demo-app/, 'never a dependent');
    assert.equal((await mise(dir, 'test', 'demo-none')).ok, false, 'an unknown name is refused');
  });
});

test('a private app repo with reviewers passes its own verify', async () => {
  await verify(
    await newborn('private-app', { private_packages_scope: '@acme', pr_reviewers: 'reviewer-a,reviewer-b' }),
    'private-app',
  );
});

test('an app repo with display versions asks for them and states its major', async () => {
  const dir = await newborn('versioned-app', { display_versions: 'true' });
  await verify(dir, 'versioned-app');
  assert.match(read(dir, '.github/workflows/on_push.yml'), /display-versions: true/);
  assert.match(read(dir, 'PLEXUS.md'), /^major: 1$/m);
});

for (const [name, answers] of [
  ['packages', { publishes_packages: 'true' }],
  ['private-packages', { publishes_packages: 'true', package_registry: 'github', private_packages_scope: '@acme' }],
] as const) {
  test(`a package repo (${name}) passes its own verify and takes a changeset in`, async () => {
    const dir = await newborn(name, answers);
    await verify(dir, name);
    put(dir, {
      'packages/demo/package.json': {
        name: '@acme/demo',
        version: '0.1.0',
        scripts: { build: 'echo build', check: 'echo check', test: 'echo test' },
      },
      '.changeset/first-change.md': '---\n"@acme/demo": minor\n---\n\nA first change.\n',
    });
    await relock(dir);
    const scoped = await mise(dir, 'verify', 'demo');
    assert.ok(scoped.ok, scoped.output);
    await sh('mise', ['exec', '--', 'pnpm', 'exec', 'changeset', 'version'], dir);
    assert.match(read(dir, 'packages/demo/package.json'), /"version": "0\.2\.0"/);
    assert.match(read(dir, 'packages/demo/CHANGELOG.md'), /^## 0\.2\.0\n\n### Minor Changes\n\n- A first change\.$/m);
    await verify(dir, name);
  });
}
