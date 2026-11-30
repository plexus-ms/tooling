// A newborn repo of the Turborepo template, born as a repo is with updates
// beside its template, passes its own five verbs (`check`, `test`, `build`,
// `e2e`, and `dev` where it has one), in each shape that changes what is
// generated: an app repo, a package repo, each also with the tenant's private
// packages, and an app repo also with display versions. A verb scopes to an app
// or a package by name, with what it depends on, and refuses an unknown one.
// Editing a test file moves the hash of `test` and leaves the hash of `build`.
// A package repo also has what a release needs: a workspace package with a
// pending changeset passes `test`, scoped to it by name, and `changeset
// version` takes the changeset in. Created by `plx new`; it needs the network
// (`mise install`, `pnpm add`).
//
//   mise run newborn          # every template
//   KEEP=1 mise run newborn   # leave the newborns in place and say where
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { born, close, mise, open, pass, put, sh, tryRun } from './helpers.ts';

let here = '';
before(async () => {
  here = await open('repo-turbo');
});
after(close);

/**
 * The verbs of the contract are still `dev`, `build` and `verify` in `plx doctor`, which the issue of the doctor
 * brings to the five (PLX-Repo/Verbs and PLX-Repo/SubVerbs name the verbs it checks); until then the newborn
 * states the two as deviations, the way a repo that does not meet a requirement does, and `mise check` runs on.
 */
function deviating(dir: string): string {
  const marker = join(dir, 'PLEXUS.md');
  const text = readFileSync(marker, 'utf8');
  const reasons = ['PLX-Repo/Verbs', 'PLX-Repo/SubVerbs'].map(
    (name) => `- \`${name}\`: doctor still expects \`verify\`.\n`,
  );
  writeFileSync(
    marker,
    `${text.replace(/^---\n/, '---\ndeviations: [PLX-Repo/Verbs, PLX-Repo/SubVerbs]\n')}${reasons.join('')}`,
  );
  return dir;
}

const newborn = async (name: string, answers: Record<string, string> = {}) =>
  deviating(await born(join(here, name), ['repo-turbo', 'updates'], { tenant: 'acme', ...answers }));

const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');

/** The verbs a repo answers with a verdict, each from the checkout as it is. */
const VERDICTS = ['check', 'test', 'build', 'e2e'];

async function passesItsVerbs(dir: string, name: string): Promise<void> {
  for (const verb of VERDICTS) await pass(dir, name, verb);
  const gone = await mise(dir, 'verify');
  assert.equal(gone.ok, false, 'no verify task is left');
}

/** The hashes of the tasks `turbo run <tasks>` would run for one package, from a dry run. */
async function hashes(dir: string, pkg: string, tasks: string[]): Promise<Record<string, string>> {
  const ran = await tryRun(
    'mise',
    ['exec', '--', 'turbo', 'run', ...tasks, `--filter=${pkg}`, '--only', '--dry=json'],
    dir,
  );
  assert.ok(ran.ok, ran.output);
  const dry = JSON.parse(ran.output.slice(ran.output.indexOf('{')));
  return Object.fromEntries(dry.tasks.map((t: { task: string; hash: string }) => [t.task, t.hash]));
}

/** The lockfile predates workspace packages added to a newborn; a frozen install (CI=true) would refuse it. */
const relock = (dir: string) => sh('mise', ['exec', '--', 'pnpm', 'install', '--lockfile-only'], dir);

describe('an app repo', () => {
  let dir = '';
  before(async () => {
    dir = await newborn('app');
  });

  test('passes its own verbs, and has no display versions unasked', async () => {
    await passesItsVerbs(dir, 'app');
    assert.doesNotMatch(read(dir, '.github/workflows/on_push.yml'), /display-versions|contents: write/);
    assert.doesNotMatch(read(dir, 'PLEXUS.md'), /^major:/m);
  });

  test('scopes a verb to an app or a package by name: build with what it depends on, e2e with what depends on it', async () => {
    put(dir, {
      'apps/demo-app/package.json': {
        name: 'demo-app',
        version: '0.0.0',
        private: true,
        scripts: { build: 'echo built apps/demo-app', e2e: 'echo e2e apps/demo-app' },
        dependencies: { 'demo-lib': 'workspace:*' },
      },
      'packages/demo-lib/package.json': {
        name: 'demo-lib',
        version: '0.0.0',
        private: true,
        scripts: { build: 'echo built packages/demo-lib' },
      },
    });
    await relock(dir);
    const app = await mise(dir, 'build', 'demo-app');
    assert.ok(app.ok, app.output);
    assert.match(app.output, /built apps\/demo-app/);
    assert.match(app.output, /built packages\/demo-lib/, 'the dependency is built with the app');
    const lib = await mise(dir, 'build', 'demo-lib');
    assert.ok(lib.ok, lib.output);
    assert.match(lib.output, /built packages\/demo-lib/);
    assert.doesNotMatch(lib.output, /built apps\/demo-app/, 'never a dependent');
    const suite = await mise(dir, 'e2e', 'demo-lib');
    assert.ok(suite.ok, suite.output);
    assert.match(suite.output, /e2e apps\/demo-app/, 'the suite of a dependent runs');
    for (const verb of ['build', 'check', 'test', 'e2e'])
      assert.equal((await mise(dir, verb, 'demo-none')).ok, false, `${verb} refuses an unknown name`);
  });

  test('editing a test file moves the hash of test and leaves the hash of build', async () => {
    put(dir, {
      'apps/hashed/package.json': {
        name: 'hashed',
        version: '0.0.0',
        private: true,
        scripts: { build: 'echo built', check: 'echo checked', test: 'echo tested' },
      },
      'apps/hashed/src/index.ts': 'export const answer = 42;\n',
      'apps/hashed/src/index.test.ts': 'export const first = 1;\n',
    });
    await relock(dir);
    const before = await hashes(dir, 'hashed', ['build', 'test']);
    put(dir, { 'apps/hashed/src/index.test.ts': 'export const first = 2;\n' });
    const after = await hashes(dir, 'hashed', ['build', 'test']);
    assert.notEqual(after.test, before.test, 'the test file is an input of test');
    assert.equal(after.build, before.build, 'and of no build');
    put(dir, { 'apps/hashed/src/index.ts': 'export const answer = 43;\n' });
    const edited = await hashes(dir, 'hashed', ['build', 'test']);
    assert.notEqual(edited.build, after.build, 'a source file still moves the build');
  });
});

test('a private app repo with reviewers passes its own verbs', async () => {
  await passesItsVerbs(
    await newborn('private-app', { private_packages_scope: '@acme', pr_reviewers: 'reviewer-a,reviewer-b' }),
    'private-app',
  );
});

test('an app repo with display versions asks for them and states its major', async () => {
  const dir = await newborn('versioned-app', { display_versions: 'true' });
  await passesItsVerbs(dir, 'versioned-app');
  assert.match(read(dir, '.github/workflows/on_push.yml'), /display-versions: true/);
  assert.match(read(dir, 'PLEXUS.md'), /^major: 1$/m);
});

for (const [name, answers] of [
  ['packages', { publishes_packages: 'true' }],
  ['private-packages', { publishes_packages: 'true', package_registry: 'github', private_packages_scope: '@acme' }],
] as const) {
  test(`a package repo (${name}) passes its own verbs and takes a changeset in`, async () => {
    const dir = await newborn(name, answers);
    await passesItsVerbs(dir, name);
    put(dir, {
      'packages/demo/package.json': {
        name: '@acme/demo',
        version: '0.1.0',
        scripts: { build: 'echo build', check: 'echo check', test: 'echo test' },
      },
      '.changeset/first-change.md': '---\n"@acme/demo": minor\n---\n\nA first change.\n',
    });
    await relock(dir);
    const scoped = await mise(dir, 'test', 'demo');
    assert.ok(scoped.ok, scoped.output);
    await sh('mise', ['exec', '--', 'pnpm', 'exec', 'changeset', 'version'], dir);
    assert.match(read(dir, 'packages/demo/package.json'), /"version": "0\.2\.0"/);
  });
}
