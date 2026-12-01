import assert from 'node:assert/strict';
import type { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Context } from '@plexus-ms/lib';
import { REPO } from '../testing/checkout.ts';
import { fakeIo, notThere, type Tree } from '../testing/fakeIo.ts';
import { appsOf, deployLegsOf, environmentOf, hashesOf, imageContextOf, legsOf, plan, readHashes } from './plan.ts';

const dryRun = JSON.stringify({
  tasks: [
    { taskId: '@acme/website#build', package: '@acme/website', hash: '0f2a', command: 'next build' },
    { taskId: '@acme/my-lib#build', package: '@acme/my-lib', hash: '4b6a' },
    { taskId: '@acme/my-app#build', package: '@acme/my-app', hash: 'c51b', command: 'next build' },
    { taskId: '@acme/solver#build', package: '@acme/solver', hash: '9e1d', command: 'make' },
    { taskId: '@acme/stub#build', package: '@acme/stub', hash: 'aaaa', command: '<NONEXISTENT>' },
    { taskId: '@other/x#build', package: '@other/x', hash: 'ffff', command: 'x' },
    // The e2e tasks of the same dry run: a suite is a package whose e2e task waits for the app's build.
    {
      taskId: '@acme/website-e2e#e2e',
      package: '@acme/website-e2e',
      hash: 'e2e1',
      command: 'playwright test',
      directory: 'e2e/website',
      dependencies: ['@acme/website#build'],
    },
    {
      taskId: '@acme/website#e2e',
      package: '@acme/website',
      hash: 'e2e2',
      command: '<NONEXISTENT>',
      directory: 'apps/website',
      dependencies: ['@acme/my-lib#build'],
    },
    {
      taskId: '@acme/tools#e2e',
      package: '@acme/tools',
      hash: 'e2e3',
      command: '<NONEXISTENT>',
      directory: 'e2e/tools',
      dependencies: ['@acme/my-app#build'],
    },
  ],
});
const packages = { website: '@acme/website', 'my-app': '@acme/my-app', solver: '@acme/solver' };
const hashes = hashesOf(dryRun, packages);
const run = { runId: '41', attempt: '1' };

/** What a context narrated so far. */
function narrated(ctx: Context): string {
  const chunks: string[] = [];
  for (let chunk = (ctx.io.stderr as PassThrough).read(); chunk !== null; chunk = (ctx.io.stderr as PassThrough).read())
    chunks.push(String(chunk));
  return chunks.join('');
}

test('hashesOf keeps the build hash of each app’s package, and the directory of the suite whose e2e waits for that build', () => {
  // The rule `mise run e2e <app>` follows too: Turbo's graph, never a directory's name.
  assert.deepEqual(hashes, [
    { app: 'website', hash: '0f2a', suites: ['e2e/website'] },
    { app: 'my-app', hash: 'c51b', suites: [] },
    { app: 'solver', hash: '9e1d', suites: [] },
  ]);
  assert.deepEqual(hashesOf(dryRun, { nope: '@acme/nope', stub: '@acme/stub' }), []);
});

test('without a turbow, readHashes runs a plain dry run of build and e2e with the Turbo the lockfile has, in the environment it is given', async () => {
  const seen: { args: string[]; cwd: string }[] = [];
  const io = fakeIo(REPO, undefined, {
    npx: (cwd, args) => {
      seen.push({ cwd, args });
      return dryRun;
    },
  });
  const env = { PLX_PLATFORM: 'linux-x64' };
  assert.deepEqual(await readHashes(new Context({}, io), '/repo', ['website'], env), {
    hashes: [{ app: 'website', hash: '0f2a', suites: ['e2e/website'] }],
    why: 'the checkout has no turbow to name the trusted cache with',
  });
  assert.deepEqual(seen, [{ cwd: '/repo', args: ['--yes', 'turbo@2.11.13', 'run', 'build', 'e2e', '--dry-run=json'] }]);
});

test('readHashes refuses to run without PLX_PLATFORM, which no build lacks, and runs nothing', async () => {
  const io = fakeIo(REPO, undefined, { npx: () => assert.fail('no dry run without the platform') });
  await assert.rejects(readHashes(new Context({}, io), '/repo', ['website'], {}), /PLX_PLATFORM is empty.*mise/s);
});

test('readHashes refuses a lockfile without Turbo for the workspace root', async () => {
  const io = fakeIo(
    { repo: { ...(REPO.repo as Tree), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\nimporters:\n  .: {}\n" } },
    undefined,
    { npx: () => assert.fail('no dry run without a locked Turbo') },
  );
  await assert.rejects(
    readHashes(new Context({}, io), '/repo', ['website'], { PLX_PLATFORM: 'linux-x64' }),
    /pnpm-lock\.yaml locks no turbo/,
  );
});

test('a leg names the runner of its e2e job from the strategy: the forge’s, a large slot, or an instance of its own', () => {
  assert.equal(legsOf(['website'], hashes, 'hybrid', run)[0]?.runner, 'exo-large-41-website-1');
  assert.equal(legsOf(['website'], hashes, 'github', run)[0]?.runner, 'ubuntu-latest');
  assert.equal(legsOf(['website'], hashes, 'on-prem', run)[0]?.runner, 'ci-large');
  assert.equal(legsOf(['my-app'], hashes, 'hybrid', { runId: '41', attempt: '2' })[0]?.runner, 'exo-large-41-my-app-2');
  assert.throws(() => legsOf(['nope'], hashes, 'hybrid', run), /no build hash for nope/);
});

test('the environment follows the branch on a push or a run by hand, and a given one stands in', () => {
  assert.equal(environmentOf('push', 'main'), 'production');
  assert.equal(environmentOf('workflow_dispatch', 'develop'), 'staging');
  assert.equal(environmentOf('push', 'feature'), '');
  assert.equal(environmentOf('pull_request', 'main'), '');
  assert.equal(environmentOf('pull_request', '12/merge', 'staging'), 'staging');
});

test('deployLegsOf: an app with a target deploys the commit’s image there, one without is named', () => {
  assert.deepEqual(deployLegsOf(['website', 'my-app'], { website: 'ssh://plexus@host-a' }, 'ghcr.io/Acme', 'abc'), {
    legs: [{ app: 'website', host: 'ssh://plexus@host-a', image: 'ghcr.io/acme/website:abc' }],
    without: ['my-app'],
  });
});

/** A forge registry, as crane sees it, holding the refs given; every look-up is recorded. */
function forge(holds: string[]) {
  const asked: string[] = [];
  const io = fakeIo(REPO, undefined, {
    crane: (_cwd, args) => {
      asked.push(args.join(' '));
      return args[0] === 'digest' && holds.includes(args[1] ?? '') ? 'sha256:abc' : notThere();
    },
  });
  return { io, asked };
}

test('every app gets a publish leg, and a large job where the plan could not ask the cache and its job’s tasks are needed', async () => {
  const { io, asked } = forge(['ghcr.io/acme/website:build-0f2a']);
  const result = await plan(new Context({}, io), '/repo', {
    apps: ['website', 'my-app', 'solver'],
    hashes,
    strategy: 'hybrid',
    prefix: 'ghcr.io/Acme',
    run,
  });
  assert.deepEqual(asked, [
    'digest ghcr.io/acme/website:build-0f2a',
    'digest ghcr.io/acme/my-app:build-c51b',
    'digest ghcr.io/acme/solver:build-9e1d',
  ]);
  assert.deepEqual(result.legs, [
    // The image is there: publish adds the commit’s tag; its suite still runs, the cache unasked.
    {
      app: 'website',
      hash: '0f2a',
      runner: 'exo-large-41-website-1',
      suites: ['e2e/website'],
      context: 'output',
      build: false,
      // Nothing asked of the trusted cache: its tasks count as work.
      large: true,
    },
    // No suite: its e2e job builds the app into the trusted cache and runs no suite; the image is missing.
    {
      app: 'my-app',
      hash: 'c51b',
      runner: 'exo-large-41-my-app-1',
      suites: [],
      context: 'output',
      build: true,
      large: true,
    },
    // A Dockerfile of its own and no suite: built from a pruned context, and no large job.
    {
      app: 'solver',
      hash: '9e1d',
      runner: 'exo-large-41-solver-1',
      suites: [],
      context: 'pruned',
      build: true,
      large: false,
    },
  ]);
  assert.equal(result.environment, '');
  assert.deepEqual(result.deploys, []);
});

test('the plan says which images exist and which publish will build', async () => {
  const { io } = forge(['ghcr.io/acme/website:build-0f2a']);
  const ctx = new Context({}, io);
  await plan(ctx, '/repo', { apps: ['website', 'my-app'], hashes, strategy: 'github', prefix: 'ghcr.io/acme', run });
  assert.equal(
    narrated(ctx),
    [
      'website: ghcr.io/acme/website:build-0f2a exists; publish tags it',
      'website: the trusted cache was not asked; a large job',
      'my-app: ghcr.io/acme/my-app:build-c51b is missing; publish builds it',
      'my-app: the trusted cache was not asked; a large job',
      '',
    ].join('\n'),
  );
});

test('a look-up that cannot run is the job’s fault, never a missing image', async () => {
  const io = fakeIo(REPO, undefined, { crane: () => undefined });
  await assert.rejects(
    plan(new Context({}, io), '/repo', { apps: ['website'], hashes, strategy: 'github', prefix: 'ghcr.io/acme', run }),
    /could not look up ghcr.io\/acme\/website:build-0f2a/,
  );
});

test('with an environment the plan adds the deploys of the apps with a target there', async () => {
  const { io } = forge([]);
  const result = await plan(new Context({}, io), '/repo', {
    apps: ['website', 'my-app'],
    hashes,
    strategy: 'on-prem',
    prefix: 'ghcr.io/acme',
    run,
    deploy: { environment: 'staging', targets: { 'my-app': 'ssh://plexus@host-a' }, sha: 'abc' },
  });
  assert.deepEqual(
    result.legs.map((l) => [l.app, l.runner, l.build]),
    [
      ['website', 'ci-large', true],
      ['my-app', 'ci-large', true],
    ],
  );
  assert.equal(result.environment, 'staging');
  assert.deepEqual(result.deploys, [{ app: 'my-app', host: 'ssh://plexus@host-a', image: 'ghcr.io/acme/my-app:abc' }]);
});

test('the apps are the directories under apps/, and a checkout without apps/ says so in one line', async () => {
  assert.deepEqual(await appsOf(new Context({}, fakeIo(REPO)), '/repo'), ['my-app', 'solver', 'website']);
  await assert.rejects(appsOf(new Context({}, fakeIo({ repo: {} })), '/repo'), (error: Error) => {
    assert.equal(error.message, '/repo has no apps/: the plan reads the apps of an app repo there');
    return true;
  });
});

test('an app without a marker builds from a pruned context; a marker that does not parse is an error that names it', async () => {
  const tree = structuredClone(REPO);
  const apps = (tree.repo as Tree).apps as Tree;
  delete (apps.website as Tree)['PLEXUS.md'];
  assert.equal(await imageContextOf(new Context({}, fakeIo(tree)), '/repo', 'website'), 'pruned');
  (apps.website as Tree)['PLEXUS.md'] = '---\ntemplates: [app-nextjs\n  - nope\n---\n';
  await assert.rejects(imageContextOf(new Context({}, fakeIo(tree)), '/repo', 'website'), /apps\/website\/PLEXUS\.md/);
});
