// A newborn package repo through the job repo of its workflows: the steps as
// the rendered workflow lists them, read out of the job's own checkout, each
// run here in its order, as a job of the forge (GITHUB_ACTIONS=true), by the
// walk of jobs.ts. The workflow itself runs only on the forge; what of a step
// this file stands in for:
//
//   actions/checkout    a fresh clone of the repo's origin at the commit of the run
//   changesets/action   what the action does with the two scripts it is given (its README and
//                       source at the pinned version): with pending changesets it runs the version
//                       script, which a "Version Packages" pull request would carry; without, the
//                       publish script, handing it CHANGESETS_OUTPUT, the file of what it published,
//                       from which the action tags and releases
//   run                 plx-ci setup itself, and the verbs
//
// A step's `if` and the expressions of its environment are the few the
// workflow may hold (packages/lib/src/packageRepoPipeline.test.ts); any other
// fails here. The machine names no cache server, so build replays nothing; the
// registry a package repo publishes to is one on loopback that takes publishes
// (registry.ts), named for the scope in the job's npmrc, as npm is a package
// repo's by default.
//
// The repo has two packages: `@acme/my-lib`, and `@acme/my-cli`, which depends
// on it and whose build and test read its build. A push to main with a pending
// changeset runs test and build and versions the packages; once that is
// merged, the next push publishes what the step build built, with nothing
// installed or built again in between. Started by hand with a dist-tag on a
// branch, the job publishes that branch's pending changesets as snapshot
// versions under the tag, versions nothing on the trunk and tags nothing. A
// repo that publishes to the forge's package registry runs on_pr's job repo
// and on_push's through build, setup mapping the owner's scope to that
// registry. Needs the network, as the newborns do.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { born, close, open, put, relock, sh } from './helpers.ts';
import { type Done, gitOk, handed, of, type Step, walk } from './jobs.ts';
import { type Registry, startRegistry } from './registry.ts';

let here = '';
let registry: Registry | undefined;
/** The npmrc of a job of this machine: the run's own, and the scope of the packages in the registry they publish to. */
let npmrc = '';

before(async () => {
  here = await open('package-pipeline');
  mkdirSync(join(here, 'held'));
  registry = await startRegistry(join(here, 'held'), { publishes: true });
  const { host } = new URL(registry.url);
  npmrc = join(here, 'job-npmrc');
  writeFileSync(
    npmrc,
    `${readFileSync(join(here, 'npmrc'), 'utf8')}@acme:registry=${registry.url}\n//${host}/:_authToken=a-publish-token\n`,
  );
});

after(async () => {
  await registry?.stop();
  await close();
});

/** A newborn package repo with the two packages, committed and pushed to a bare origin of its own; the origin. */
async function packageRepo(name: string, answers: Record<string, string> = {}): Promise<string> {
  const repo = await born(join(here, name), ['repo-turbo', 'updates'], {
    tenant: 'acme',
    publishes_packages: 'true',
    ...answers,
  });
  const manifest = (pkg: string, extra: Record<string, unknown> = {}) => ({
    name: `@acme/${pkg}`,
    version: '0.1.0',
    type: 'module',
    exports: './dist/index.js',
    files: ['dist'],
    scripts: { build: 'node build.js', check: 'echo check', test: 'node --test' },
    ...extra,
  });
  put(repo, {
    'packages/my-lib/package.json': manifest('my-lib'),
    'packages/my-lib/build.js':
      "import { mkdirSync, writeFileSync } from 'node:fs';\n\nmkdirSync('dist', { recursive: true });\nwriteFileSync('dist/index.js', 'export const answer = 42;\\n');\n",
    'packages/my-cli/package.json': manifest('my-cli', { dependencies: { '@acme/my-lib': 'workspace:^' } }),
    'packages/my-cli/build.js':
      "import { mkdirSync, writeFileSync } from 'node:fs';\nimport { answer } from '@acme/my-lib';\n\nmkdirSync('dist', { recursive: true });\nwriteFileSync('dist/index.js', `export const doubled = ${answer * 2};\\n`);\n",
    'packages/my-cli/answer.test.js':
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { answer } from '@acme/my-lib';\n\ntest('my-lib is built before my-cli is tested', () => {\n  assert.equal(answer, 42);\n});\n",
    '.changeset/first-change.md': '---\n"@acme/my-lib": minor\n---\n\nA first change.\n',
  });
  await relock(repo);
  await sh('mise', ['run', 'lint', '--write'], repo);
  // The trunk is main, whatever branch git gives a new repository on this machine (init.defaultBranch).
  await gitOk(repo, 'branch', '-M', 'main');
  await gitOk(repo, 'add', '-A');
  await gitOk(repo, 'commit', '--no-verify', '-q', '-m', 'born');
  const origin = join(here, `${name}.git`);
  await gitOk(here, 'clone', '-q', '--bare', repo, origin);
  return origin;
}

let jobs = 0;

/**
 * The job repo of `workflow` in the repo of `origin`, on a run at `ref` (a branch of the origin), started by hand
 * with `snapshot` where given: its steps as the job's checkout lists them, in their order, each as the forge would run
 * it, up to and including the step `last` where given. A failed step skips the steps after it.
 */
async function repoJob(
  origin: string,
  workflow: 'on_pr' | 'on_push',
  ref: string,
  options: { snapshot?: string; last?: string } = {},
): Promise<{ job: string; done: Done[]; ok: boolean; published: string }> {
  const job = join(here, 'jobs', String(jobs));
  const temp = join(here, 'runner', String(jobs++));
  const files = { GITHUB_OUTPUT: join(temp, 'output'), GITHUB_ENV: join(temp, 'env') };
  const published = join(temp, 'changesets-output.ndjson');
  const snapshot = options.snapshot ?? '';
  await gitOk(here, 'clone', '-q', '--branch', ref, origin, job);
  await gitOk(job, 'remote', 'set-url', 'origin', 'https://github.com/acme/my-libs.git');
  mkdirSync(temp, { recursive: true });
  const steps: Step[] = parse(readFileSync(join(job, '.github', 'workflows', `${workflow}.yml`), 'utf8')).jobs.repo
    .steps;
  const { done, ok } = await walk(steps, {
    job,
    env: {
      GITHUB_ACTIONS: 'true',
      CI: 'true',
      GITHUB_REPOSITORY: 'acme/my-libs',
      GITHUB_ACTOR: 'a-maintainer',
      GITHUB_WORKFLOW: workflow,
      GITHUB_EVENT_NAME: workflow === 'on_pr' ? 'pull_request' : options.snapshot ? 'workflow_dispatch' : 'push',
      GITHUB_REF_NAME: ref,
      GITHUB_SHA: await gitOk(job, 'rev-parse', 'HEAD'),
      RUNNER_TEMP: temp,
      NPM_CONFIG_USERCONFIG: npmrc,
    },
    files,
    values: { '${{ github.token }}': 'a-job-token', '${{ inputs.snapshot }}': snapshot },
    conditions: {
      "${{ inputs.snapshot == '' }}": ({ failed }) => !failed && snapshot === '',
      "${{ inputs.snapshot != '' }}": ({ failed }) => !failed && snapshot !== '',
    },
    action: async (step, shell) => {
      if (!step.uses?.startsWith('changesets/action@'))
        throw new Error(`a step this file does not stand in for: ${JSON.stringify(step)}`);
      const pending = readdirSync(join(job, '.changeset')).filter((f) => f.endsWith('.md'));
      return pending.length
        ? shell(String(step.with?.['version-script']))
        : shell(String(step.with?.['publish-script']), { CHANGESETS_OUTPUT: published });
    },
    last: options.last,
  });
  return { job, done, ok, published: existsSync(published) ? readFileSync(published, 'utf8') : '' };
}

const conclusions = (run: { done: Done[] }) => run.done.map((d) => [d.step, d.conclusion]);
const failure = (run: { done: Done[] }) => {
  const failed = run.done.find((d) => d.conclusion === 'failure');
  return `${failed?.step} failed:\n${failed?.output}`;
};

const MISE = 'jdx/mise-action@7e2b3c3d1450331892809a84e22e30e3f52c1e92';
const CHANGESETS = 'changesets/action@ae32849d5ba541f9ae29e40e22a623bc13562f51';
const SNAPSHOT_STEPS = [
  'pnpm exec changeset version --snapshot "$SNAPSHOT"',
  'pnpm exec changeset publish --tag "$SNAPSHOT" --no-git-tag',
];

let npmOrigin = '';

test('a push to main with a pending changeset runs test and build, my-cli after my-lib, and the action versions the packages', async () => {
  npmOrigin = await packageRepo('npm');
  const run = await repoJob(npmOrigin, 'on_push', 'main');
  assert.ok(run.ok, failure(run));
  assert.deepEqual(conclusions(run), [
    ['checkout', 'success'],
    [MISE, 'success'],
    ['setup', 'success'],
    ['mise run test', 'success'],
    ['mise run build', 'success'],
    [CHANGESETS, 'success'],
    [SNAPSHOT_STEPS[0], 'skipped'],
    [SNAPSHOT_STEPS[1], 'skipped'],
  ]);
  assert.match(of(run, 'mise run test').output, /my-lib is built before my-cli is tested/);
  assert.equal(readFileSync(join(run.job, 'packages/my-cli/dist/index.js'), 'utf8'), 'export const doubled = 84;\n');
  // The version script took the changeset in: my-lib's minor, and my-cli's patch for the dependency it moved.
  const version = (pkg: string) =>
    JSON.parse(readFileSync(join(run.job, 'packages', pkg, 'package.json'), 'utf8')).version;
  assert.deepEqual([version('my-lib'), version('my-cli')], ['0.2.0', '0.1.1']);
  assert.deepEqual(registry?.published, {}, 'nothing published');
});

test('merged, the next push publishes what build built, nothing installed or built in between, and hands the action what it published', async () => {
  // The "Version Packages" pull request, merged: the version script's result on main.
  const clone = join(here, 'version-packages');
  await gitOk(here, 'clone', '-q', npmOrigin, clone);
  await sh('mise', ['trust', '-q'], clone);
  await sh('mise', ['exec', '--', 'pnpm', 'install', '--frozen-lockfile'], clone);
  await sh('mise', ['exec', '--', 'pnpm', 'exec', 'changeset', 'version'], clone);
  await sh('mise', ['exec', '--', 'pnpm', 'install', '--lockfile-only'], clone);
  await gitOk(clone, 'add', '-A');
  await gitOk(clone, 'commit', '--no-verify', '-q', '-m', 'chore: version packages');
  await gitOk(clone, 'push', '-q', 'origin', 'HEAD');

  const run = await repoJob(npmOrigin, 'on_push', 'main');
  assert.ok(run.ok, failure(run));
  assert.equal(of(run, CHANGESETS).conclusion, 'success');
  const action = of(run, CHANGESETS).output;
  assert.doesNotMatch(
    action,
    /turbo run|> node build\.js|Packages: \+/,
    'the publish step neither builds nor installs',
  );
  const published = registry?.published ?? {};
  assert.deepEqual(published['@acme/my-lib']?.['dist-tags'], { latest: '0.2.0' });
  assert.deepEqual(published['@acme/my-cli']?.['dist-tags'], { latest: '0.1.1' });
  // The tarball holds the build of the step build, and the published dependency on my-lib is a range.
  const cli = published['@acme/my-cli']?.versions['0.1.1'] as { dist: { tarball: string }; dependencies: object };
  assert.deepEqual(cli.dependencies, { '@acme/my-lib': '^0.2.0' });
  const tarball = Buffer.from(await (await fetch(cli.dist.tarball)).arrayBuffer());
  const unpacked = join(here, 'unpacked');
  mkdirSync(unpacked);
  writeFileSync(join(unpacked, 'my-cli.tgz'), tarball);
  await sh('tar', ['-xzf', 'my-cli.tgz'], unpacked);
  assert.equal(readFileSync(join(unpacked, 'package/dist/index.js'), 'utf8'), 'export const doubled = 84;\n');
  // What the action tags and releases from: one line per package published.
  const events = run.published
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { packageName?: string });
  assert.deepEqual(events.map((e) => e.packageName).sort(), ['@acme/my-cli', '@acme/my-lib'], run.published);
});

test('started by hand with a dist-tag on a branch, it publishes the branch’s pending changesets as snapshot versions under the tag, and versions and tags nothing on the trunk', async () => {
  const clone = join(here, 'my-change');
  await gitOk(here, 'clone', '-q', npmOrigin, clone);
  await gitOk(clone, 'checkout', '-q', '-b', 'my-change');
  put(clone, { '.changeset/my-change.md': '---\n"@acme/my-cli": patch\n---\n\nMy change.\n' });
  await gitOk(clone, 'add', '-A');
  await gitOk(clone, 'commit', '--no-verify', '-q', '-m', 'my change');
  await gitOk(clone, 'push', '-q', 'origin', 'HEAD');
  const main = await gitOk(npmOrigin, 'rev-parse', 'main');

  const run = await repoJob(npmOrigin, 'on_push', 'my-change', { snapshot: 'my-change' });
  assert.ok(run.ok, failure(run));
  assert.deepEqual(conclusions(run).slice(5), [
    [CHANGESETS, 'skipped'],
    [SNAPSHOT_STEPS[0], 'success'],
    [SNAPSHOT_STEPS[1], 'success'],
  ]);
  const cli = registry?.published['@acme/my-cli']?.['dist-tags'] ?? {};
  assert.equal(cli.latest, '0.1.1', 'latest stays');
  assert.match(cli['my-change'] ?? '', /^0\.0\.0-my-change-\d+$/);
  assert.equal(await gitOk(npmOrigin, 'rev-parse', 'main'), main);
  assert.equal(await gitOk(run.job, 'tag', '--list'), '', 'no tag');
});

test('a repo that publishes to the forge’s registry runs on_pr’s job repo and on_push’s through build, setup mapping the owner’s scope to that registry', async () => {
  const origin = await packageRepo('github', { package_registry: 'github' });
  const pr = await repoJob(origin, 'on_pr', 'main');
  assert.ok(pr.ok, failure(pr));
  assert.deepEqual(conclusions(pr), [
    ['checkout', 'success'],
    [MISE, 'success'],
    ['setup', 'success'],
    ['mise run test', 'success'],
  ]);
  const push = await repoJob(origin, 'on_push', 'main', { last: 'mise run build' });
  assert.ok(push.ok, failure(push));
  assert.equal(of(push, 'mise run build').conclusion, 'success');
  const written = handed(join(here, 'runner', String(jobs - 1), 'env')).NPM_CONFIG_USERCONFIG ?? '';
  const rc = readFileSync(written, 'utf8');
  assert.match(rc, /^\/\/npm\.pkg\.github\.com\/:_authToken=a-job-token$/m);
  assert.match(rc, /^@acme:registry=https:\/\/npm\.pkg\.github\.com\/?$/m);
});
