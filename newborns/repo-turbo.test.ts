// A newborn repo of the Turborepo template, born as a repo is with updates
// beside its template, passes its own five verdicts (`check`, `test`, `build`,
// `e2e`, `publish`) in each shape that changes what is generated: an app repo,
// a package repo, each also with the tenant's private packages, and one repo
// with the answer `postgres`, which installs the binary and shows its version. `check`, `build` and `test` scope
// to an app or a package by name with what it depends on, `e2e` with what
// depends on it, and each refuses an unknown name; `publish` runs every
// project's publish script after its build, then makes every app's image, runs
// no other verb, and accepts a name and ignores it. Editing a test file
// moves the hash of `test` and leaves the hash of `build`. In an app repo, a
// change to a workspace package runs `check` and `test` again of every project
// that imports it, directly or through another package, and replays those of
// the others and those after a change to a README; neither runs a build. The answer's major
// moves `test` and `e2e` and nothing else. The pre-commit hook fixes a format
// error and accepts the commit, and refuses it without `depends = "lint"`.
// `mise e2e` works first in a fresh clone. A package repo also has what a
// release needs: a workspace package with a pending changeset passes `test`,
// scoped to it by name, and `changeset version` takes the changeset in, with a
// changelog that `check` then accepts. Created by `plx new`; it needs the network (`mise install`,
// `pnpm add`).
//
//   mise run newborn          # every template
//   KEEP=1 mise run newborn   # leave the newborns in place and say where
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { parse } from 'yaml';
import { born, close, ENVIRONMENTS, git, mise, open, pass, put, relock, sh, tryRun } from './helpers.ts';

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

/** The workflow `name` of `dir`, parsed. */
const workflow = (dir: string, name: string) => parse(read(dir, `.github/workflows/${name}.yml`));

/** The workflows of `dir` by file name. */
const workflows = (dir: string) => readdirSync(join(dir, '.github', 'workflows')).sort();

describe('an app repo', () => {
  let dir = '';
  before(async () => {
    dir = await newborn('app');
  });

  test('passes its own verbs', async () => {
    await passesItsVerbs(dir, 'app');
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
    // publish makes every app's image, so it accepts a name and ignores it.
    for (const verb of VERDICTS.filter((v) => v !== 'publish')) {
      const unknown = await mise(dir, verb, 'demo-none');
      assert.equal(unknown.ok, false, `${verb} refuses an unknown name`);
      assert.match(unknown.output, /no app or package demo-none/, `${verb} says why`);
    }
  });
});
// A repo that declares its environments: its workflows are read, and its verbs are not run, since it has no stack,
// of which `plx doctor` asks a file for each environment.
describe('an app repo that declares its environments', () => {
  let dir = '';
  before(async () => {
    dir = await newborn('declared', { environments: ENVIRONMENTS });
  });

  test('runs on_push on the branch of each declared environment and on_commit on every other, and promotes staging from main after a green run there', () => {
    const branches = ['env/staging', 'env/production'];
    assert.deepEqual(workflow(dir, 'on_push').on.push, { branches });
    assert.doesNotMatch(
      read(dir, '.github/workflows/on_push.yml'),
      /contents: write/,
      'its push workflow writes no tag',
    );
    assert.deepEqual(workflow(dir, 'on_commit').on.push['branches-ignore'], branches);
    assert.deepEqual(workflows(dir), [
      'on_commit.yml',
      'on_pr.yml',
      'on_push.yml',
      'plx-update.yml',
      'promote-staging.yml',
    ]);
    const promotion = workflow(dir, 'promote-staging');
    assert.deepEqual(promotion.on.workflow_run, {
      workflows: ['on_commit', 'on_push'],
      types: ['completed'],
      branches: ['main'],
    });
    assert.equal(promotion.jobs.promote.steps.at(-1).run, 'plx -y promote staging');
  });

  test('promoting an environment from another one instead renders the same workflow, with the other two branch names', async () => {
    const other = await newborn('promotes-from-staging', {
      environments: '{staging: {promotes_from: main}, production: {promotes_from: staging, auto_promote: true}}',
    });
    assert.deepEqual(workflows(other), [
      'on_commit.yml',
      'on_pr.yml',
      'on_push.yml',
      'plx-update.yml',
      'promote-production.yml',
    ]);
    assert.deepEqual(workflow(other, 'promote-production').on.workflow_run.branches, ['env/staging']);
    assert.equal(
      read(other, '.github/workflows/promote-production.yml'),
      read(dir, '.github/workflows/promote-staging.yml')
        .replaceAll('branches: [main]', 'branches: [env/staging]')
        .replaceAll('promote-staging', 'promote-production')
        .replaceAll('promote staging', 'promote production')
        .replaceAll('env/staging to the head of main', 'env/production to the head of env/staging')
        .replaceAll('on main, the branch staging promotes from', 'on env/staging, the branch production promotes from'),
    );
  });
});

test('publish runs the publish of every project after its build, never cached, then every app’s image, and no other verb; a name is ignored', async () => {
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
    for (const app of ['shipped', 'other'])
      assert.match(
        ran.output,
        new RegExp(`build-ran apps/${app}[\\s\\S]*publish-ran apps/${app}`),
        `${app}'s build, then its publish (${again})`,
      );
    assert.doesNotMatch(ran.output, /(check|test|e2e)-ran/, 'no other verb');
    // Neither has a Dockerfile, so neither is an app with an image; the step runs and finds none.
    assert.match(ran.output, /image: no app found/);
  }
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

/**
 * What a run did with each task it printed, by Turbo's id of the task (`my-app:check`): `ran` for a miss, `replayed`
 * for a hit. Turbo names the task as the prefix of its lines on a terminal, and as the heading of its group in a job of
 * the forge.
 */
function outcomes(output: string): Record<string, 'ran' | 'replayed'> {
  const found: Record<string, 'ran' | 'replayed'> = {};
  for (const [, task, status] of output.matchAll(/(?:^|::group::)([\w@/.-]+:\w+)(?:: |\n)cache (hit|miss)/gm))
    found[task as string] = status === 'miss' ? 'ran' : 'replayed';
  return found;
}

test('in an app repo, a change to a workspace package runs check and test again of what depends on it, also through another package, and of nothing else', async () => {
  const dir = await newborn('imports');
  // my-app imports my-lib, which imports my-base; my-other imports nothing. The packages export their source and build
  // nothing, as an app repo's do; the app has a build, which neither check nor test may run.
  projects(dir, {
    'my-base': { verbs: ['check', 'test'] },
    'my-lib': { verbs: ['check', 'test'], needs: ['my-base'] },
    'my-app': { verbs: ['build', 'check', 'test'], needs: ['my-lib'] },
    'my-other': { verbs: ['check', 'test'] },
  });
  const ALL = ['my-base', 'my-lib', 'my-app', 'my-other'];
  for (const name of ALL) put(dir, { [`packages/${name}/src/index.ts`]: 'export const answer = 42;\n' });
  await relock(dir);
  // Committed, as a repo is: before its first commit Turbo hashes the logs it writes under .turbo, which git ignores.
  await git(dir, 'add', '-A');
  const committed = await git(dir, 'commit', '--no-verify', '-q', '-m', 'born');
  assert.ok(committed.ok, committed.output);
  /** `mise run test`, which runs check first: what it did with the check and the test of each project. */
  const tested = async () => {
    const ran = await mise(dir, 'test');
    assert.ok(ran.ok, ran.output);
    assert.doesNotMatch(ran.output, /build-ran/, 'neither check nor test runs a build');
    return outcomes(ran.output);
  };
  const every = (outcome: 'ran' | 'replayed', names: string[]) =>
    Object.fromEntries(names.flatMap((name) => ['check', 'test'].map((verb) => [`${name}:${verb}`, outcome])));

  assert.deepEqual(await tested(), every('ran', ALL), 'a first run runs every task');
  assert.deepEqual(await tested(), every('replayed', ALL), 'a second replays every task');

  put(dir, { 'packages/my-base/src/index.ts': 'export const answer = 43;\n' });
  assert.deepEqual(
    await tested(),
    { ...every('ran', ['my-base', 'my-lib', 'my-app']), ...every('replayed', ['my-other']) },
    'a change to my-base runs its own tasks again and those of what imports it, directly or through my-lib',
  );

  put(dir, { 'packages/my-other/src/index.ts': 'export const answer = 43;\n' });
  assert.deepEqual(
    await tested(),
    { ...every('replayed', ['my-base', 'my-lib', 'my-app']), ...every('ran', ['my-other']) },
    'a change to my-other runs its own tasks again and no other',
  );

  put(dir, { 'packages/my-base/README.md': 'What my-base is.\n' });
  assert.deepEqual(await tested(), every('replayed', ALL), "a package's README is no input of a check or a test");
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
