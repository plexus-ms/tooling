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
// registry.
//
// Then the job on a runner host's slot, which names its two cache servers (the
// stand-ins of caches.ts, each on a port of loopback): a development machine
// has run the repo's test against the shared one, and has then put a wrong
// dist/ of a package there, under the hash its build has in the job: my-lib's,
// which my-cli imports, and, where my-cli's own turbo.json has its test read
// its own build, my-cli's. Whether the trusted server answers or not, the
// published tarballs hold what the job built, the job's check and test replay
// the development machine's verdicts, and the job asks the shared server for
// no build put wrong. Needs the network and Docker, as the newborns do.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { parse } from 'yaml';
import { type Caches, requests, startCaches } from './caches.ts';
import { born, close, freePort, open, put, relock, sh } from './helpers.ts';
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

/**
 * A newborn package repo with the two packages at `version`, and `files` beside them, committed and pushed to a bare
 * origin of its own; the origin. With `pending`, the default, a changeset is pending for my-lib; without, the next
 * push publishes `version`.
 */
async function packageRepo(
  name: string,
  answers: Record<string, string> = {},
  { version = '0.1.0', pending = true, files = {} as Record<string, unknown> } = {},
): Promise<string> {
  const repo = await born(join(here, name), ['repo-turbo', 'updates'], {
    tenant: 'acme',
    publishes_packages: 'true',
    ...answers,
  });
  const manifest = (pkg: string, extra: Record<string, unknown> = {}) => ({
    name: `@acme/${pkg}`,
    version,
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
    ...(pending && { '.changeset/first-change.md': '---\n"@acme/my-lib": minor\n---\n\nA first change.\n' }),
    ...files,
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
 * it, up to and including the step `last` where given. A failed step skips the steps after it. The repository is
 * acme/`repo` on the forge, my-libs by default, and `env` is what the machine adds to the job's environment.
 */
async function repoJob(
  origin: string,
  workflow: 'on_pr' | 'on_push',
  ref: string,
  options: { snapshot?: string; last?: string; repo?: string; env?: Record<string, string> } = {},
): Promise<{ job: string; done: Done[]; ok: boolean; published: string; handed: Record<string, string> }> {
  const job = join(here, 'jobs', String(jobs));
  const temp = join(here, 'runner', String(jobs++));
  const files = { GITHUB_OUTPUT: join(temp, 'output'), GITHUB_ENV: join(temp, 'env') };
  const published = join(temp, 'changesets-output.ndjson');
  const snapshot = options.snapshot ?? '';
  const repo = `acme/${options.repo ?? 'my-libs'}`;
  await gitOk(here, 'clone', '-q', '--branch', ref, origin, job);
  await gitOk(job, 'remote', 'set-url', 'origin', `https://github.com/${repo}.git`);
  mkdirSync(temp, { recursive: true });
  const steps: Step[] = parse(readFileSync(join(job, '.github', 'workflows', `${workflow}.yml`), 'utf8')).jobs.repo
    .steps;
  const { done, ok } = await walk(steps, {
    job,
    env: {
      GITHUB_ACTIONS: 'true',
      CI: 'true',
      GITHUB_REPOSITORY: repo,
      GITHUB_ACTOR: 'a-maintainer',
      GITHUB_WORKFLOW: workflow,
      GITHUB_EVENT_NAME: workflow === 'on_pr' ? 'pull_request' : options.snapshot ? 'workflow_dispatch' : 'push',
      GITHUB_REF_NAME: ref,
      GITHUB_SHA: await gitOk(job, 'rev-parse', 'HEAD'),
      RUNNER_TEMP: temp,
      NPM_CONFIG_USERCONFIG: npmrc,
      ...options.env,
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
  return {
    job,
    done,
    ok,
    published: existsSync(published) ? readFileSync(published, 'utf8') : '',
    handed: handed(files.GITHUB_ENV),
  };
}

let unpacked = 0;

/** The files of `dist/` in the tarball the registry holds of `name` at `version`, each with its content. */
async function distOf(name: string, version: string): Promise<Record<string, string>> {
  const manifest = registry?.published[name]?.versions[version] as { dist: { tarball: string } } | undefined;
  assert.ok(manifest, `${name}@${version} is not published`);
  const dir = join(here, 'unpacked', String(unpacked++));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.tgz'), Buffer.from(await (await fetch(manifest.dist.tarball)).arrayBuffer()));
  await sh('tar', ['-xzf', 'package.tgz'], dir);
  const dist = join(dir, 'package', 'dist');
  return Object.fromEntries(readdirSync(dist).map((file) => [file, readFileSync(join(dist, file), 'utf8')]));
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
  const cli = published['@acme/my-cli']?.versions['0.1.1'] as { dependencies: object };
  assert.deepEqual(cli.dependencies, { '@acme/my-lib': '^0.2.0' });
  assert.deepEqual(await distOf('@acme/my-cli', '0.1.1'), { 'index.js': 'export const doubled = 84;\n' });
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

describe('on a runner host’s slot, after a development machine put a wrong dist/ of a package into the shared cache', () => {
  const TOKENS = { shared: 'a-shared-token', trusted: 'a-trusted-token' };
  let caches: Caches | undefined;
  let shared = '';
  let trusted = '';
  /** What the shared server logged. */
  let sharedLog: string[] = [];

  before(async () => {
    mkdirSync(join(here, 'caches'));
    caches = await startCaches(join(here, 'caches'), ['acme-ci-turbo', 'acme-ci-turbo-trusted']);
    const sharedPort = await freePort();
    sharedLog = await caches.serve('acme-ci-turbo', sharedPort, TOKENS.shared);
    const trustedPort = await freePort();
    await caches.serve('acme-ci-turbo-trusted', trustedPort, TOKENS.trusted);
    shared = `http://127.0.0.1:${sharedPort}`;
    trusted = `http://127.0.0.1:${trustedPort}`;
  });

  after(async () => {
    await caches?.stop();
  });

  /** A development machine's clone of `origin`, as acme/`repo`, its tools and packages installed. */
  async function machine(origin: string, repo: string): Promise<string> {
    const dir = join(here, 'machines', repo);
    await gitOk(here, 'clone', '-q', origin, dir);
    await gitOk(dir, 'remote', 'set-url', 'origin', `https://github.com/acme/${repo}.git`);
    await sh('sh', ['-c', 'mise trust -q && mise install -q'], dir);
    await sh('mise', ['exec', '--', 'pnpm', 'install', '--frozen-lockfile'], dir);
    return dir;
  }

  /**
   * Puts `files`, by their paths in the repo, into the shared cache as the artifact of the task whose hash is `hash`
   * for the team acme-`repo`, as Turbo writes one (a tar, compressed with zstd): what a development machine with the
   * shared token can do.
   */
  async function poison(hash: string, repo: string, files: Record<string, string>): Promise<void> {
    const dir = join(here, 'poison', hash);
    put(dir, files);
    const body = zstdCompressSync(execFileSync('tar', ['-cf', '-', '-C', dir, ...Object.keys(files)]));
    const answer = await fetch(`${shared}/v8/artifacts/${hash}?slug=acme-${repo}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${TOKENS.shared}`, 'Content-Type': 'application/octet-stream' },
      body,
    });
    assert.ok(answer.ok, `the shared server took no artifact: ${answer.status}`);
  }

  /** The job of each case, how many lines the shared server had logged before it, and the hash put wrong. */
  const runs: Record<string, Awaited<ReturnType<typeof repoJob>> & { from: number; hash: string }> = {};

  /** What a wrong build of each package writes, beside a file that no build of it writes. */
  const WRONG = { 'my-lib': 'export const answer = 41;\n', 'my-cli': 'export const doubled = 82;\n' };
  const CASES = [
    { name: 'the trusted server answers', answers: true, version: '1.0.0', wrong: 'my-lib' },
    { name: 'the trusted server does not answer', answers: false, version: '2.0.0', wrong: 'my-lib' },
    {
      // A package whose own turbo.json has its test read its own build, which ^build does not name.
      name: 'the trusted server answers and my-cli’s test reads my-cli’s own build',
      answers: true,
      version: '3.0.0',
      wrong: 'my-cli',
      files: { 'packages/my-cli/turbo.json': { extends: ['//'], tasks: { test: { dependsOn: ['build'] } } } },
    },
  ] as const;

  for (const { name, answers, version, wrong, ...rest } of CASES)
    test(`where ${name}, the job publishes what it built, and nothing of the shared cache`, async () => {
      const repo = `my-libs-${version.replaceAll('.', '-')}`;
      const files = 'files' in rest ? rest.files : {};
      const origin = await packageRepo(repo, {}, { version, pending: false, files });
      // The development machine's pass of test, which wrote the builds it read to the shared cache too.
      const dev = await machine(origin, repo);
      await sh('mise', ['run', 'test'], dev, { PLX_TURBO_SHARED: shared, PLX_TURBO_SHARED_TOKEN: TOKENS.shared });
      // The hash of the package's build as the job has it: Turbo's, in a checkout of the commit, in a job.
      await sh(
        'mise',
        ['exec', '--', 'sh', '-c', `turbo run build --filter=@acme/${wrong} --dry=json > dry.json`],
        dev,
        {
          GITHUB_ACTIONS: 'true',
          CI: 'true',
        },
      );
      const tasks: { taskId: string; hash: string }[] = JSON.parse(readFileSync(join(dev, 'dry.json'), 'utf8')).tasks;
      const hash = tasks.find((task) => task.taskId === `@acme/${wrong}#build`)?.hash ?? '';
      assert.match(hash, /^[0-9a-f]{16}$/);
      await poison(hash, repo, {
        [`packages/${wrong}/.turbo/turbo-build.log`]: '> node build.js\n',
        [`packages/${wrong}/dist/index.js`]: WRONG[wrong],
        [`packages/${wrong}/dist/stale.js`]: 'export const stale = true;\n',
      });

      const from = sharedLog.length;
      const run = await repoJob(origin, 'on_push', 'main', {
        repo,
        env: {
          PLX_TURBO_SHARED: shared,
          PLX_TURBO_SHARED_TOKEN: TOKENS.shared,
          PLX_TURBO_TRUSTED: answers ? trusted : `http://127.0.0.1:${await freePort()}`,
          PLX_TURBO_TRUSTED_TOKEN: TOKENS.trusted,
        },
      });
      assert.ok(run.ok, failure(run));
      runs[name] = { ...run, from, hash };
      assert.equal(run.handed.PLX_TURBO_TRUSTED, answers ? undefined : 'local');
      assert.match(`${of(run, 'mise run test').output}${of(run, 'mise run build').output}`, new RegExp(hash));
      assert.equal(of(run, CHANGESETS).conclusion, 'success');
      assert.deepEqual(await distOf('@acme/my-lib', version), { 'index.js': 'export const answer = 42;\n' });
      assert.deepEqual(await distOf('@acme/my-cli', version), { 'index.js': 'export const doubled = 84;\n' });
    });

  test('in each, check and test replay the development machine’s verdicts from the shared cache, which the job asks for no build put wrong', () => {
    assert.deepEqual(
      Object.keys(runs),
      CASES.map((c) => c.name),
    );
    for (const [server, run] of Object.entries(runs)) {
      const tested = of(run, 'mise run test').output;
      for (const task of ['@acme/my-lib:check', '@acme/my-cli:check', '@acme/my-lib:test', '@acme/my-cli:test'])
        assert.match(
          tested,
          new RegExp(`(?:${task}: |::group::${task}\\n)cache hit, replaying logs`),
          `${task} ${server}`,
        );
      const asked = requests(sharedLog.slice(run.from));
      assert.ok(asked.length > 0, `the shared server was asked for the verdicts (${server})`);
      assert.deepEqual(
        asked.filter((line) => line.includes(run.hash)),
        [],
        `the shared server was asked nothing of the build put wrong (${server})`,
      );
    }
  });
});
