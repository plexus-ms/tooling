// A newborn repo of the Turborepo template, born as a repo is with updates
// beside its template, passes its own five verdicts (`check`, `test`, `build`,
// `e2e`, `publish`) in each shape that changes what is generated: an app repo,
// a package repo, each also with the tenant's private packages, an app repo
// also with display versions, and one repo with the answer `postgres`, which
// installs the binary and shows its version. `check`, `build` and `test` scope
// to an app or a package by name with what it depends on, `e2e` with what
// depends on it, and each refuses an unknown name; `publish` runs an app's
// publish script after its own build and no other verb. Editing a test file
// moves the hash of `test` and leaves the hash of `build`; the answer's major
// moves `test` and `e2e` and nothing else. The pre-commit hook fixes a format
// error and accepts the commit, and refuses it without `depends = "lint"`.
// `mise e2e` works first in a fresh clone. A package repo also has what a release needs: a workspace
// package with a pending changeset passes `test`, scoped to it by name, and
// `changeset version` takes the changeset in, with a changelog that `check`
// then accepts. Created by `plx new`; it needs the network (`mise install`,
// `pnpm add`).
//
//   mise run newborn          # every template
//   KEEP=1 mise run newborn   # leave the newborns in place and say where
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { born, close, git, mise, open, pass, put, relock, sh, tryRun } from './helpers.ts';

let here = '';
before(async () => {
  here = await open('repo-turbo');
});
after(close);

/** A newborn, which has no `verify` task. */
async function newborn(name: string, answers: Record<string, string> = {}): Promise<string> {
  const dir = await born(join(here, name), ['repo-turbo', 'updates'], { tenant: 'acme', ...answers });
  assert.doesNotMatch(read(dir, 'mise.toml'), /^\[tasks\.verify\]/m, 'a repo is born without verify');
  return dir;
}

const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');

/** The verbs a repo answers with a verdict, each from the checkout as it is. */
const VERDICTS = ['check', 'test', 'build', 'e2e', 'publish'];

async function passesItsVerbs(dir: string, name: string): Promise<void> {
  for (const verb of VERDICTS) await pass(dir, name, verb);
}

/** The hashes of the tasks `turbo run <tasks>` would run for one package and what it needs, by task id, from a dry run. */
async function hashes(dir: string, pkg: string, tasks: string[]): Promise<Record<string, string>> {
  const ran = await tryRun('mise', ['exec', '--', 'turbo', 'run', ...tasks, `--filter=${pkg}`, '--dry=json'], dir);
  assert.ok(ran.ok, ran.output);
  const dry = JSON.parse(ran.output.slice(ran.output.indexOf('{')));
  return Object.fromEntries(dry.tasks.map((t: { taskId: string; hash: string }) => [t.taskId, t.hash]));
}

/** Projects of a newborn: each prints what it did, so that a run shows which ones it ran. `needs` are workspace dependencies. */
function projects(dir: string, specs: Record<string, { verbs: string[]; needs?: string[] }>): void {
  for (const [name, { verbs, needs = [] }] of Object.entries(specs))
    put(dir, {
      [`packages/${name}/package.json`]: {
        name,
        version: '0.0.0',
        private: true,
        scripts: Object.fromEntries(verbs.map((verb) => [verb, `echo ${verb}-ran packages/${name}`])),
        dependencies: Object.fromEntries(needs.map((need) => [need, 'workspace:*'])),
      },
    });
}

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

  test('scopes a verb to a project by name: with what it depends on, e2e with what depends on it, and refuses an unknown name', async () => {
    // Under packages/, where plx doctor asks nothing of a project, so that a refusal can only be the name's.
    projects(dir, {
      'demo-lib': { verbs: ['build', 'check', 'test'] },
      'demo-app': { verbs: ['build', 'check', 'test', 'e2e'], needs: ['demo-lib'] },
      'demo-other': { verbs: ['build', 'check', 'test', 'e2e'] },
    });
    await relock(dir);
    for (const verb of ['build', 'check', 'test']) {
      const app = await mise(dir, verb, 'demo-app');
      assert.ok(app.ok, app.output);
      assert.match(app.output, new RegExp(`${verb}-ran packages/demo-app`), `${verb} of the app`);
      assert.match(app.output, new RegExp(`${verb}-ran packages/demo-lib`), `${verb} of what the app depends on`);
      assert.doesNotMatch(app.output, new RegExp(`${verb}-ran packages/demo-other`), `${verb} of no other project`);
      const lib = await mise(dir, verb, 'demo-lib');
      assert.ok(lib.ok, lib.output);
      assert.match(lib.output, new RegExp(`${verb}-ran packages/demo-lib`));
      assert.doesNotMatch(lib.output, new RegExp(`${verb}-ran packages/demo-(app|other)`), `${verb} of no dependent`);
    }
    // test runs check first, with the same name.
    const tested = await mise(dir, 'test', 'demo-lib');
    assert.match(tested.output, /check-ran packages\/demo-lib/);
    assert.doesNotMatch(tested.output, /check-ran packages\/demo-(app|other)/, 'the name goes on to check');
    const suite = await mise(dir, 'e2e', 'demo-lib');
    assert.ok(suite.ok, suite.output);
    assert.match(suite.output, /e2e-ran packages\/demo-app/, 'the suite of a dependent runs');
    assert.doesNotMatch(suite.output, /e2e-ran packages\/demo-other/, 'and of no unrelated project');
    for (const verb of VERDICTS) {
      const unknown = await mise(dir, verb, 'demo-none');
      assert.equal(unknown.ok, false, `${verb} refuses an unknown name`);
      assert.match(unknown.output, /no app or package demo-none/, `${verb} says why`);
    }
  });
});

test('publish runs the publish of an app after its build, never cached, and no other verb', async () => {
  const dir = await newborn('publishing-app');
  put(dir, {
    'apps/shipped/package.json': {
      name: 'shipped',
      version: '0.0.0',
      private: true,
      scripts: {
        build: 'echo build-ran apps/shipped',
        check: 'echo check-ran apps/shipped',
        test: 'echo test-ran apps/shipped',
        e2e: 'echo e2e-ran apps/shipped',
        publish: 'echo publish-ran apps/shipped',
      },
    },
    'apps/other/package.json': {
      name: 'other',
      version: '0.0.0',
      private: true,
      scripts: { build: 'echo build-ran apps/other', publish: 'echo publish-ran apps/other' },
    },
  });
  await relock(dir);
  for (const again of [1, 2]) {
    const ran = await mise(dir, 'publish', 'shipped');
    assert.ok(ran.ok, ran.output);
    assert.match(
      ran.output,
      /build-ran apps\/shipped[\s\S]*publish-ran apps\/shipped/,
      `its build, then it (${again})`,
    );
    assert.doesNotMatch(ran.output, /(check|test|e2e)-ran|apps\/other/, 'no other verb, no other app');
  }
  const all = await mise(dir, 'publish');
  assert.match(all.output, /publish-ran apps\/other/, 'without a name, every project');
});

test('in a repo with one app, editing a test file moves the hash of test and leaves the hash of build', async () => {
  // A repo of its own: the app has no marker or compose file, which only a run of plx doctor would ask for.
  const dir = await newborn('one-app');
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
  assert.notEqual(after['hashed#test'], before['hashed#test'], 'the test file is an input of test');
  assert.equal(after['hashed#build'], before['hashed#build'], 'and of no build');
  put(dir, { 'apps/hashed/src/index.ts': 'export const answer = 43;\n' });
  const edited = await hashes(dir, 'hashed', ['build', 'test']);
  assert.notEqual(edited['hashed#build'], after['hashed#build'], 'a source file still moves the build');
});

test('mise e2e works first in a fresh clone: it installs what it needs', async () => {
  const dir = await newborn('fresh');
  projects(dir, { suite: { verbs: ['e2e'] } });
  await relock(dir);
  await git(dir, 'add', '-A');
  const committed = await git(dir, 'commit', '--no-verify', '-q', '-m', 'born');
  assert.ok(committed.ok, committed.output);
  const clone = join(here, 'fresh-clone');
  const cloned = await git(here, 'clone', '-q', dir, clone);
  assert.ok(cloned.ok, cloned.output);
  const installed = await tryRun('sh', ['-c', 'mise trust && mise install'], clone);
  assert.ok(installed.ok, installed.output);
  const ran = await mise(clone, 'e2e');
  assert.ok(ran.ok, ran.output);
  assert.match(ran.output, /e2e-ran packages\/suite/);
});

describe('the hooks', () => {
  const UNFORMATTED = 'export const   a = {b:   1};\n';
  let dir = '';
  before(async () => {
    dir = await newborn('hooks');
    projects(dir, { fmt: { verbs: ['check', 'test'] } });
    await relock(dir);
    await git(dir, 'add', '-A');
    const first = await git(dir, 'commit', '-q', '-m', 'born');
    assert.ok(first.ok, first.output);
  });

  test('a commit with a fixable format error is fixed and accepted; without depends = lint it is refused', async () => {
    put(dir, { 'packages/fmt/src/one.ts': UNFORMATTED });
    await git(dir, 'add', '-A');
    const fixed = await git(dir, 'commit', '-m', 'one');
    assert.ok(fixed.ok, fixed.output);
    assert.notEqual(read(dir, 'packages/fmt/src/one.ts'), UNFORMATTED, 'the lint fixed the file');
    assert.equal((await git(dir, 'status', '--porcelain')).output.trim(), '', 'and the fix is in the commit');

    const hook = read(dir, 'hk.pkl');
    assert.match(hook, /^ *depends = "lint"\n/m);
    writeFileSync(join(dir, 'hk.pkl'), hook.replace(/^ *depends = "lint"\n/m, ''));
    await git(dir, 'add', '-A');
    const unhooked = await git(dir, 'commit', '--no-verify', '-q', '-m', 'without depends');
    assert.ok(unhooked.ok, unhooked.output);
    put(dir, { 'packages/fmt/src/two.ts': UNFORMATTED });
    await git(dir, 'add', '-A');
    const refused = await git(dir, 'commit', '-m', 'two');
    assert.equal(refused.ok, false, 'check runs beside the fix and sees the unformatted file');
  });
});

describe('a repo that answers postgres', () => {
  let dir = '';
  before(async () => {
    dir = await newborn('postgres', { postgres: '18.6' });
    projects(dir, { 'pg-lib': { verbs: ['build'] } });
    // What a test of the app sees of the database: the major, which only a variable declared in env reaches.
    put(dir, {
      'packages/pg-app/package.json': {
        name: 'pg-app',
        version: '0.0.0',
        private: true,
        scripts: {
          build: 'echo built',
          check: 'echo checked',
          test: 'echo major=$PLX_POSTGRES_MAJOR',
          e2e: 'echo e2e',
        },
        dependencies: { 'pg-lib': 'workspace:*' },
      },
    });
    await relock(dir);
  });

  test('installs the binary at that version, and the test of an app sees the major', async () => {
    appendTask(dir);
    const version = await mise(dir, 'postgres-version');
    assert.ok(version.ok, version.output);
    assert.match(version.output, /postgres \(PostgreSQL\) 18\.6\b/);
    const tested = await mise(dir, 'test');
    assert.ok(tested.ok, tested.output);
    assert.match(tested.output, /major=18/);
    await passesItsVerbs(dir, 'postgres');
  });

  test('changing the major moves the hashes of test and e2e and of nothing else', async () => {
    const tasks = ['build', 'check', 'test', 'e2e'];
    const before = await hashes(dir, 'pg-app', tasks);
    // What plx apply writes to mise.toml for the answer 17.12; the binary is not installed for a hash.
    writeFileSync(
      join(dir, 'mise.toml'),
      read(dir, 'mise.toml').replace('PLX_POSTGRES_MAJOR = "18"', 'PLX_POSTGRES_MAJOR = "17"'),
    );
    const after = await hashes(dir, 'pg-app', tasks);
    const moved = Object.keys(after).filter((id) => after[id] !== before[id]);
    assert.deepEqual(moved.sort(), ['pg-app#e2e', 'pg-app#test']);
  });
});

/** A root task that runs the database server's binary, as a test of an app would. */
function appendTask(dir: string): void {
  writeFileSync(
    join(dir, 'mise.toml'),
    `${read(dir, 'mise.toml')}\n[tasks.postgres-version]\ndescription = "The version of the pinned binary"\nrun = "postgres --version"\n`,
  );
}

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
    assert.match(read(dir, 'packages/demo/CHANGELOG.md'), /^## 0\.2\.0\n\n### Minor Changes\n\n- A first change\.$/m);
    await pass(dir, name, 'check');
  });
}
