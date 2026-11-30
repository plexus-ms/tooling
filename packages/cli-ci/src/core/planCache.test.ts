// The plan asks Turbo's trusted cache, in its dry run, which tasks of an app's
// large job it holds, and gives the app a large job only where there is work.
// The dry runs here hold the shape Turbo 2.11.13 gives a task when a remote
// cache is named, `cache: { local, remote, status, source, timeSaved }`, seen
// against the cache server the step starts; a Turbo that drops or renames it
// fails these tests, and the plan then gives every app its job.
import assert from 'node:assert/strict';
import type { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Context } from '@plexus-ms/lib';
import { app, REPO } from '../testing/checkout.ts';
import { fakeIo, notThere, type Tree } from '../testing/fakeIo.ts';
import { hashesOf, outputsOf, plan, readHashes } from './plan.ts';

type Status = 'HIT' | 'MISS' | undefined;

/** A task of a dry run with the cache named: its cache status, or no cache field at all where `status` is undefined. */
function task(id: string, hash: string, command: string, status: Status, extra: object = {}) {
  const [pkg] = id.split('#');
  const cache =
    status === 'HIT'
      ? { local: false, remote: true, status, source: 'REMOTE', timeSaved: 2119 }
      : { local: false, remote: false, status, timeSaved: 0 };
  return { taskId: id, package: pkg, hash, command, ...(status ? { cache } : {}), ...extra };
}

/**
 * The dry run of `build e2e` for website (two suites), my-app (no suite, from
 * the output), solver (a Dockerfile of its own, no suite) and worker (a
 * Dockerfile of its own, a suite), with the statuses given.
 */
function dryRun(s: {
  website?: Status;
  websiteE2e?: Status;
  websiteSmoke?: Status;
  myApp?: Status;
  solver?: Status;
  worker?: Status;
  workerE2e?: Status;
  nonexistent?: Status;
}) {
  return JSON.stringify({
    tasks: [
      task('@acme/website#build', '0f2a', 'next build', s.website),
      task('@acme/website-e2e#e2e', 'e2e1', 'playwright test', s.websiteE2e, {
        directory: 'e2e/website',
        dependencies: ['@acme/website#build'],
      }),
      // A second suite of website: `mise run e2e website` runs both.
      task('@acme/website-smoke#e2e', 'e2e6', 'playwright test', s.websiteSmoke, {
        directory: 'e2e/website-smoke',
        dependencies: ['@acme/website#build'],
      }),
      // A task the package does not define: always MISS, never work.
      task('@acme/website#e2e', 'e2e2', '<NONEXISTENT>', s.nonexistent ?? 'MISS', { directory: 'apps/website' }),
      // A package that waits for website's build and has no e2e of its own: no suite, never work.
      task('@acme/docs#e2e', 'e2e5', '<NONEXISTENT>', s.nonexistent ?? 'MISS', {
        directory: 'docs',
        dependencies: ['@acme/website#build'],
      }),
      task('@acme/my-app#build', 'c51b', 'next build', s.myApp),
      task('@acme/my-app#e2e', 'e2e3', '<NONEXISTENT>', s.nonexistent ?? 'MISS', { directory: 'apps/my-app' }),
      task('@acme/solver#build', '9e1d', 'make', s.solver),
      task('@acme/worker#build', '7a7a', 'make', s.worker),
      task('@acme/worker-e2e#e2e', 'e2e4', 'node e2e.js', s.workerE2e, {
        directory: 'e2e/worker',
        dependencies: ['@acme/worker#build'],
      }),
    ],
  });
}

const packages = {
  website: '@acme/website',
  'my-app': '@acme/my-app',
  solver: '@acme/solver',
  worker: '@acme/worker',
};
const run = { runId: '41', attempt: '1' };

/** REPO with worker, an app with a Dockerfile of its own, and a turbow at the root unless `turbow` is false. */
function checkout(turbow = true): Tree {
  const tree = structuredClone(REPO);
  const repo = tree.repo as Tree;
  (repo.apps as Tree).worker = app('@acme/worker', []);
  if (turbow) repo.turbow = '#!/bin/sh\n';
  return tree;
}

/** What a context narrated so far. */
function narrated(ctx: Context): string {
  const chunks: string[] = [];
  for (let chunk = (ctx.io.stderr as PassThrough).read(); chunk !== null; chunk = (ctx.io.stderr as PassThrough).read())
    chunks.push(String(chunk));
  return chunks.join('');
}

/** The plan of the four apps for a dry run, the forge's registry holding `holds`; the apps that get a large job. */
async function large(statuses: Parameters<typeof dryRun>[0], holds: string[] = []): Promise<string[]> {
  const io = fakeIo(checkout(), undefined, {
    crane: (_cwd, args) => (holds.includes(args[1] ?? '') ? 'sha256:abc' : notThere('crane')),
  });
  const result = await plan(new Context({}, io), '/repo', {
    apps: Object.keys(packages),
    hashes: hashesOf(dryRun(statuses), packages),
    strategy: 'github',
    prefix: 'ghcr.io/acme',
    run,
  });
  return result.legs.filter((l) => l.large).map((l) => l.app);
}

const ALL_HIT = {
  website: 'HIT',
  websiteE2e: 'HIT',
  websiteSmoke: 'HIT',
  myApp: 'HIT',
  solver: 'HIT',
  worker: 'HIT',
  workerE2e: 'HIT',
} as const;
const IMAGES = ['website', 'my-app', 'solver', 'worker'].map(
  (a) => `ghcr.io/acme/${a}:build-${{ website: '0f2a', 'my-app': 'c51b', solver: '9e1d', worker: '7a7a' }[a]}`,
);

test('hashesOf reads whether the cache holds an app’s build and the e2e of all its suites; a task without a cache field leaves it unknown', () => {
  const [website, myApp] = hashesOf(
    dryRun({ website: 'HIT', websiteE2e: 'MISS', websiteSmoke: 'HIT', myApp: 'MISS' }),
    packages,
  );
  assert.deepEqual(website?.suites, ['e2e/website', 'e2e/website-smoke']);
  assert.deepEqual(website?.cached, { build: true, e2e: false });
  // No suite: there is no e2e to hold, which is no work.
  assert.deepEqual(myApp?.cached, { build: false, e2e: true });
  // A Turbo whose dry run gives no cache field for a task: unknown, never a hit.
  assert.equal(hashesOf(dryRun({ websiteE2e: 'HIT' }), packages)[0]?.cached, undefined);
  // The second suite without a status: the app's statuses are unknown, not a MISS the cache answered.
  assert.equal(hashesOf(dryRun({ ...ALL_HIT, websiteSmoke: undefined }), packages)[0]?.cached, undefined);
});

test('an app with two suites gets a large job when the e2e of either is a MISS or unknown, and none when both are HITs', async () => {
  assert.deepEqual(await large({ ...ALL_HIT, websiteE2e: 'MISS' }, IMAGES), ['website']);
  assert.deepEqual(await large({ ...ALL_HIT, websiteSmoke: 'MISS' }, IMAGES), ['website']);
  assert.deepEqual(await large({ ...ALL_HIT, websiteSmoke: undefined }, IMAGES), ['website']);
  assert.deepEqual(await large({ ...ALL_HIT, websiteE2e: undefined }, IMAGES), ['website']);
  assert.deepEqual(await large(ALL_HIT, IMAGES), []);
});

test('an app with a suite gets a large job when its build or its suite’s e2e is a MISS, whatever the registry holds', async () => {
  assert.deepEqual(await large(ALL_HIT, IMAGES), []);
  assert.deepEqual(await large({ ...ALL_HIT, website: 'MISS' }, IMAGES), ['website']);
  assert.deepEqual(await large({ ...ALL_HIT, websiteE2e: 'MISS' }, IMAGES), ['website']);
});

test('an app without a suite, built from the output, gets a large job only when its image is missing and its build a MISS', async () => {
  // Image present: publish tags it, and its build is not needed.
  assert.deepEqual(await large({ ...ALL_HIT, myApp: 'MISS' }, IMAGES), []);
  const without = IMAGES.filter((i) => !i.includes('/my-app:'));
  // Image missing, build a HIT: publish restores it from the trusted cache.
  assert.deepEqual(await large(ALL_HIT, without), []);
  // Image missing, build a MISS: its large job builds it into the trusted cache for publish.
  assert.deepEqual(await large({ ...ALL_HIT, myApp: 'MISS' }, without), ['my-app']);
});

test('an app with a Dockerfile of its own and no suite never gets a large job; with a suite, as any app with one', async () => {
  assert.deepEqual(await large({ ...ALL_HIT, solver: 'MISS' }, []).then((l) => l.filter((a) => a === 'solver')), []);
  assert.deepEqual(await large({ ...ALL_HIT, workerE2e: 'MISS' }, IMAGES), ['worker']);
  assert.deepEqual(await large({ ...ALL_HIT, worker: 'MISS' }, IMAGES), ['worker']);
});

test('a task the package does not define is no MISS that asks for a large job', async () => {
  assert.deepEqual(await large({ ...ALL_HIT, nonexistent: 'MISS' }, IMAGES), []);
});

test('what the plan cannot find out counts as work: every task unknown gives each app whose job’s tasks are needed its job', async () => {
  // No cache field anywhere: all unknown. my-app's image is there, so its build is not needed; solver has no suite.
  assert.deepEqual(await large({}, IMAGES), ['website', 'worker']);
  assert.deepEqual(await large({}, []), ['website', 'my-app', 'worker']);
});

test('the outputs: the matrix of the large jobs is the apps with work, publish fans out over every app', async () => {
  const io = fakeIo(checkout(), undefined, { crane: () => notThere('crane') });
  const result = await plan(new Context({}, io), '/repo', {
    apps: Object.keys(packages),
    hashes: hashesOf(dryRun({ ...ALL_HIT, website: 'MISS' }), packages),
    strategy: 'github',
    prefix: 'ghcr.io/acme',
    run,
  });
  const outputs = outputsOf(result);
  assert.deepEqual(
    JSON.parse(outputs.matrix).map((l: { app: string }) => l.app),
    ['website'],
  );
  assert.deepEqual(
    JSON.parse(outputs.apps).map((l: { app: string }) => l.app),
    ['website', 'my-app', 'solver', 'worker'],
  );
  assert.equal(outputs.deploys, '[]');
  assert.equal(outputs.environment, '');
});

/** A checkout's Io whose turbow answers as `turbow` says: its stdout, its stderr, or a failure. */
function asking(tree: Tree, turbow: { out?: string; err: string; fails?: boolean }, npx: string = dryRun({})) {
  const calls: { command: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const io = fakeIo(tree, undefined, {
    mktemp: () => '/scratch/plx-ci-turbo',
    chmod: () => '',
    rm: (_cwd, args) => {
      calls.push({ command: 'rm', args });
      return '';
    },
    sh: (_cwd, args, _input, env) => {
      calls.push({ command: 'sh', args, env });
      // `sh -c 'exec ./turbow "$@" 2>"$0"' <file> …`: turbow's stderr goes to the file.
      const file = args[2] ?? '';
      const parts = file.split('/').filter(Boolean);
      const name = parts.pop() ?? '';
      let node = tree;
      for (const part of parts) {
        node[part] ??= {};
        node = node[part] as Tree;
      }
      node[name] = turbow.err;
      return turbow.fails ? undefined : turbow.out;
    },
    npx: (_cwd, args) => {
      calls.push({ command: 'npx', args });
      return npx;
    },
  });
  return { ctx: new Context({}, io), calls };
}

const PLATFORM = { PLX_PLATFORM: 'linux-x64', PATH: '/usr/bin' };

test('readHashes asks the trusted cache through turbow, with the Turbo the lockfile has first on its PATH', async () => {
  const { ctx, calls } = asking(checkout(), {
    out: dryRun(ALL_HIT),
    err: 'turbow: the trusted remote cache at http://127.0.0.1:8586, team acme-web\n',
  });
  const read = await readHashes(ctx, '/repo', ['website', 'my-app'], PLATFORM);
  assert.equal(read.why, '');
  assert.deepEqual(read.hashes[0]?.cached, { build: true, e2e: true });
  const [sh] = calls;
  assert.deepEqual(sh?.args, [
    '-c',
    'exec ./turbow "$@" 2>"$0"',
    '/scratch/plx-ci-turbo/turbow.err',
    'trusted',
    'run',
    'build',
    'e2e',
    '--dry-run=json',
  ]);
  assert.equal(sh?.env?.PATH, '/scratch/plx-ci-turbo:/usr/bin');
  assert.equal(calls.filter((c) => c.command !== 'rm').length, 1, 'no second dry run');
});

test('a plan that cannot ask the cache says why in one line and leaves every status unknown', async () => {
  const cases: [string, Tree, Parameters<typeof asking>[1], RegExp][] = [
    [
      'a tenant without the bucket',
      checkout(),
      { out: dryRun({ website: 'MISS' }), err: 'turbow: without a remote cache: the tenant has no trusted bucket\n' },
      /^the tenant has no trusted bucket$/,
    ],
    [
      'a job without the step',
      checkout(),
      {
        fails: true,
        err: 'turbow: in a job of the forge, build and e2e need the trusted cache server, and this job started none (PLX_TURBO_TRUSTED is unset); they never use the shared one\n',
      },
      /this job started none/,
    ],
    [
      'a dry run without cache fields',
      checkout(),
      { out: dryRun({}), err: 'turbow: the trusted remote cache at http://127.0.0.1:8586, team acme-web\n' },
      /^Turbo’s dry run \(turbo@2\.11\.13\) gave no cache status for @acme\/website#build$/,
    ],
    [
      'a server that does not answer',
      checkout(),
      {
        out: dryRun({
          website: 'MISS',
          websiteE2e: 'MISS',
          myApp: 'MISS',
          solver: 'MISS',
          worker: 'MISS',
          workerE2e: 'MISS',
        }),
        // What Turbo 2.11.13 writes when the named server does not answer; every status is then a MISS.
        err: [
          'turbow: the trusted remote cache at http://127.0.0.1:8586, team acme-web',
          ' WARNING     • Remote caching unavailable (Could not connect to "http://127.0.0.1:8586")',
          ' WARNING  Remote artifact cache is temporarily unavailable; retrying after a 30-second cooldown',
          '',
        ].join('\n'),
      },
      /^Remote caching unavailable \(Could not connect to "http:\/\/127\.0\.0\.1:8586"\)$/,
    ],
    [
      'a turbow that fails with words of its own',
      checkout(),
      { fails: true, err: 'something went wrong first\nboom: the end of it\n' },
      /^turbow failed: boom: the end of it$/,
    ],
    [
      'a checkout without turbow',
      checkout(false),
      { err: '' },
      /^the checkout has no turbow to name the trusted cache with$/,
    ],
  ];
  for (const [name, tree, turbow, why] of cases) {
    const { ctx } = asking(tree, turbow);
    const read = await readHashes(ctx, '/repo', ['website'], PLATFORM);
    assert.match(read.why, why, name);
    assert.equal(read.hashes[0]?.cached, undefined, name);
    assert.equal(read.hashes[0]?.hash, '0f2a', name);
  }
});

test('the plan says what it asked and which apps get a large job', async () => {
  const io = fakeIo(checkout(), undefined, {
    crane: (_cwd, args) => (IMAGES.includes(args[1] ?? '') ? 'sha256:abc' : notThere('crane')),
  });
  const ctx = new Context({}, io);
  await plan(ctx, '/repo', {
    apps: ['website', 'my-app'],
    hashes: hashesOf(dryRun({ ...ALL_HIT, websiteE2e: 'MISS' }), packages),
    strategy: 'github',
    prefix: 'ghcr.io/acme',
    run,
  });
  assert.equal(
    narrated(ctx),
    [
      'website: ghcr.io/acme/website:build-0f2a exists; publish tags it',
      'website: in the trusted cache, build HIT, e2e/website MISS, e2e/website-smoke HIT (a MISS: not found, or not answered); a large job',
      'my-app: ghcr.io/acme/my-app:build-c51b exists; publish tags it',
      'my-app: in the trusted cache, build HIT; no large job',
      '',
    ].join('\n'),
  );
});

test('the turbo turbow runs is the lockfile’s, and its directory is removed whatever the dry run ended in', async () => {
  const cases: [string, Parameters<typeof asking>[1]][] = [
    [
      'asked',
      { out: dryRun(ALL_HIT), err: 'turbow: the trusted remote cache at http://127.0.0.1:8586, team acme-web\n' },
    ],
    [
      'a server that does not answer',
      {
        out: dryRun({}),
        err: ' WARNING     • Remote caching unavailable (Could not connect to "http://127.0.0.1:8586")\n',
      },
    ],
    ['a failing turbow', { fails: true, err: 'boom\n' }],
  ];
  for (const [name, turbow] of cases) {
    const tree = checkout();
    const { ctx, calls } = asking(tree, turbow);
    await readHashes(ctx, '/repo', ['website'], PLATFORM);
    const shim = ((tree.scratch as Tree)['plx-ci-turbo'] as Tree).turbo;
    assert.equal(shim, '#!/bin/sh\nexec npx --yes turbo@2.11.13 "$@"\n', name);
    assert.deepEqual(calls.at(-1), { command: 'rm', args: ['-rf', '/scratch/plx-ci-turbo'] }, name);
  }
});
