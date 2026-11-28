// A newborn repo of the Turborepo template passes its own `verify`, in each
// shape that changes what is generated: an app repo, a package repo, each also
// with the tenant's private packages, and an app repo also with display
// versions. In an app repo a verb scopes to an app or a package by name, with
// what it depends on, and refuses an unknown one. A package repo also has what
// a release needs: a workspace package with a pending changeset passes
// `verify`, scoped to it by name, and `changeset version` takes the changeset
// in. Created by `plx new`; it needs the network (`mise install`, `pnpm add`).
//
//   mise run newborn          # every template
//   KEEP=1 mise run newborn   # leave the newborns in place and say where
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { born, mise, put, scratch, sh, verify } from './helpers.ts';

const here = scratch('repo-turbo');
after(() => here.remove());

const newborn = (name: string, answers: Record<string, string> = {}) =>
  born(join(here.dir, name), ['repo-turbo'], { tenant: 'acme', ...answers });

const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');

/** The lockfile predates workspace packages added to a newborn; a frozen install (CI=true) would refuse it. */
const relock = (dir: string) => sh('mise', ['exec', '--', 'pnpm', 'install', '--lockfile-only'], dir);

describe('an app repo', () => {
  let dir = '';
  before(() => {
    dir = newborn('app');
  });

  test('passes its own verify, and has no display versions unasked', () => {
    verify(dir, 'app');
    assert.doesNotMatch(read(dir, '.github/workflows/on_push.yml'), /display-versions|contents: write/);
    assert.doesNotMatch(read(dir, 'PLEXUS.md'), /^major:/m);
  });

  test('scopes a verb to an app or a package by name, with what it depends on', () => {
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
    relock(dir);
    const app = mise(dir, 'test', 'demo-app');
    assert.ok(app.ok, app.output);
    assert.match(app.output, /tested apps\/demo-app/);
    assert.match(app.output, /tested packages\/demo-lib/, 'the dependency is tested with the app');
    const lib = mise(dir, 'test', 'demo-lib');
    assert.ok(lib.ok, lib.output);
    assert.match(lib.output, /tested packages\/demo-lib/);
    assert.doesNotMatch(lib.output, /tested apps\/demo-app/, 'never a dependent');
    assert.equal(mise(dir, 'test', 'demo-none').ok, false, 'an unknown name is refused');
  });
});

test('a private app repo with reviewers passes its own verify', () => {
  verify(
    newborn('private-app', { private_packages_scope: '@acme', pr_reviewers: 'reviewer-a,reviewer-b' }),
    'private-app',
  );
});

test('an app repo with display versions asks for them and states its major', () => {
  const dir = newborn('versioned-app', { display_versions: 'true' });
  verify(dir, 'versioned-app');
  assert.match(read(dir, '.github/workflows/on_push.yml'), /display-versions: true/);
  assert.match(read(dir, 'PLEXUS.md'), /^major: 1$/m);
});

for (const [name, answers] of [
  ['packages', { publishes_packages: 'true' }],
  ['private-packages', { publishes_packages: 'true', package_registry: 'github', private_packages_scope: '@acme' }],
] as const) {
  test(`a package repo (${name}) passes its own verify and takes a changeset in`, () => {
    const dir = newborn(name, answers);
    verify(dir, name);
    put(dir, {
      'packages/demo/package.json': {
        name: '@acme/demo',
        version: '0.1.0',
        scripts: { build: 'echo build', check: 'echo check', test: 'echo test' },
      },
      '.changeset/first-change.md': '---\n"@acme/demo": minor\n---\n\nA first change.\n',
    });
    relock(dir);
    const scoped = mise(dir, 'verify', 'demo');
    assert.ok(scoped.ok, scoped.output);
    sh('mise', ['exec', '--', 'pnpm', 'exec', 'changeset', 'version'], dir);
    assert.match(read(dir, 'packages/demo/package.json'), /"version": "0\.2\.0"/);
  });
}
