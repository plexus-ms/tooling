import assert from 'node:assert/strict';
import type { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Context } from '@plexus-ms/lib';
import { fakeIo, notThere, type Tree } from '../testing/fakeIo.ts';
import { deployLegsOf, environmentOf, hashesOf, legsOf, plan, readHashes } from './plan.ts';

const dryRun = JSON.stringify({
  tasks: [
    { taskId: '@acme/website#build', package: '@acme/website', hash: '0f2a', command: 'next build' },
    { taskId: '@acme/my-lib#build', package: '@acme/my-lib', hash: '4b6a' },
    { taskId: '@acme/my-app#build', package: '@acme/my-app', hash: 'c51b', command: 'next build' },
    { taskId: '@acme/solver#build', package: '@acme/solver', hash: '9e1d', command: 'make' },
    { taskId: '@acme/stub#build', package: '@acme/stub', hash: 'aaaa', command: '<NONEXISTENT>' },
    { taskId: '@other/x#build', package: '@other/x', hash: 'ffff', command: 'x' },
  ],
});
const packages = { website: '@acme/website', 'my-app': '@acme/my-app', solver: '@acme/solver' };
const hashes = hashesOf(dryRun, packages);
const run = { runId: '41', attempt: '1' };

/** The lockfile of pnpm 11 and later: the package manager's document, then the workspace's. */
const LOCKFILE = [
  '---',
  "lockfileVersion: '9.0'",
  'importers:',
  '  .:',
  '    packageManagerDependencies:',
  '      pnpm:',
  '        specifier: 12.21.0',
  '        version: 12.21.0',
  '---',
  "lockfileVersion: '9.0'",
  'importers:',
  '  .:',
  '    devDependencies:',
  '      turbo:',
  '        specifier: ^2.9.0',
  '        version: 2.11.13',
  '  apps/site:',
  '    dependencies:',
  '      next:',
  '        specifier: ^16',
  '        version: 16.4.6',
  '',
].join('\n');

/** An app's directory: its package.json and the marker `plx new` writes, with the templates it lists. */
const app = (name: string, templates: string[]): Tree => ({
  'package.json': JSON.stringify({ name }),
  'PLEXUS.md': `---\ntemplates: [${templates.join(', ')}]\nname: '${name}'\nprofile: stateless\n---\n`,
});

/** A suite at e2e/<dir>, the package the template e2e-playwright renders. */
const suite = (of: string): Tree => ({
  'package.json': JSON.stringify({
    name: `${of}-e2e`,
    scripts: { e2e: 'playwright test' },
    devDependencies: { [of]: 'workspace:*', '@playwright/test': '^1.65.1' },
  }),
});

/** A checkout with three apps: website and my-app from app-nextjs, solver with a Dockerfile of its own; a suite for website only. */
const REPO: Tree = {
  repo: {
    'package.json': JSON.stringify({ devDependencies: { turbo: '^2.9.0' } }),
    'pnpm-lock.yaml': LOCKFILE,
    apps: {
      website: app('@acme/website', ['app-nextjs']),
      'my-app': app('@acme/my-app', ['app-nextjs']),
      solver: app('@acme/solver', []),
    },
    e2e: { website: suite('@acme/website'), tools: { 'package.json': JSON.stringify({ name: 'tools' }) } },
  },
};

/** What a context narrated so far. */
function narrated(ctx: Context): string {
  const chunks: string[] = [];
  for (let chunk = (ctx.io.stderr as PassThrough).read(); chunk !== null; chunk = (ctx.io.stderr as PassThrough).read())
    chunks.push(String(chunk));
  return chunks.join('');
}

test('hashesOf keeps the build hash of each app’s package and nothing else', () => {
  assert.deepEqual(hashes, [
    { app: 'website', hash: '0f2a' },
    { app: 'my-app', hash: 'c51b' },
    { app: 'solver', hash: '9e1d' },
  ]);
  assert.deepEqual(hashesOf(dryRun, { nope: '@acme/nope', stub: '@acme/stub' }), []);
});

test('readHashes runs the dry run of build with the Turbo the lockfile has, in the environment it is given', async () => {
  const seen: { args: string[]; cwd: string }[] = [];
  const io = fakeIo(REPO, undefined, {
    npx: (cwd, args) => {
      seen.push({ cwd, args });
      return dryRun;
    },
  });
  const env = { PLX_PLATFORM: 'linux-x64' };
  assert.deepEqual(await readHashes(new Context({}, io), '/repo', ['website'], env), [
    { app: 'website', hash: '0f2a' },
  ]);
  assert.deepEqual(seen, [{ cwd: '/repo', args: ['--yes', 'turbo@2.11.13', 'run', 'build', '--dry-run=json'] }]);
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
      return args[0] === 'digest' && holds.includes(args[1] ?? '') ? 'sha256:abc' : notThere('crane');
    },
  });
  return { io, asked };
}

test('every app gets a leg: its e2e job runs whatever the registry holds, and publish builds only a missing image', async () => {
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
    // The image is there: its e2e job runs all the same, and publish adds the commit's tag.
    {
      app: 'website',
      hash: '0f2a',
      runner: 'exo-large-41-website-1',
      suite: 'e2e/website',
      context: 'output',
      build: false,
    },
    // No suite: its e2e job builds the app into the trusted cache and runs no suite; the image is missing.
    { app: 'my-app', hash: 'c51b', runner: 'exo-large-41-my-app-1', suite: '', context: 'output', build: true },
    // A Dockerfile of its own: the image is built from a pruned context, not from the build output.
    { app: 'solver', hash: '9e1d', runner: 'exo-large-41-solver-1', suite: '', context: 'pruned', build: true },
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
      'my-app: ghcr.io/acme/my-app:build-c51b is missing; publish builds it',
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
