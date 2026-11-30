// A newborn app repo through its pipeline: the commands the jobs of its
// workflows call (_check.yml, _e2e.yml, _publish-deploy.yml and _deploy.yml),
// in the order the jobs run and each job from a fresh clone of the repo's
// origin, with its tools installed as a job installs them. The workflows
// themselves run only on the forge; what of them this file stands in for:
//
//   test      mise run test
//   plan      plx-ci plan --deploy, in the repo's mise environment, with crane
//   e2e       per app: mise run build <app>, the suite's Chromium, mise run e2e <app>
//   publish   per app: plx-ci publish <app> <hash> <sha>, under the strategy github,
//             through this machine's Docker, into a registry on loopback
//   deploy    per deploy: plx deploy, over an ssh that runs each line here with
//             bash, into a directory standing in for the host's /opt/stacks, with
//             this machine's Docker
//
// The repo has one app from app-nextjs, `web`, with its E2E suite. Turbo's
// two remote caches are stood in for by one local cache directory that every
// clone shares (TURBO_CACHE_DIR; turbow runs the verbs uncached-remote, as a
// newborn's PLX_TURBO_* are none): what a later job finds there is what an
// earlier one wrote. The first run builds the app in its e2e job, publishes
// the image from a restore of that output under build-<hash> and the commit,
// and deploys it healthy. A second run on the same content runs no task,
// every Turbo task a cache hit, finds the image, builds none, and leaves the
// app running. A change to a spec alone runs the suite again and moves no
// build hash: publish builds no image and the deploy restarts nothing. Needs
// Docker and the network, as the newborns do.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { after, before, test } from 'node:test';
import { born, close, freePort, git, open, put, relock, sh, tryRun } from './helpers.ts';

const BROWSERS = join(import.meta.dirname, '..', 'node_modules', '.cache', 'ms-playwright');
/** The app's server-actions key, as the vault would hand it to a build: made up. */
const KEY = 'bmV3Ym9ybi1zZXJ2ZXItYWN0aW9ucy1rZXktMzJieXQ=';
const CRANE = 'crane@0.22.1';

let here = '';
let origin = '';
let registry = '';
let container = '';
let port = 0;
/** Every job's environment beyond the world's: the caches every clone shares, and where the images go. */
let env: Record<string, string> = {};
const deployments: string[] = [];

/** `git` that must succeed. */
async function gitOk(dir: string, ...args: string[]): Promise<string> {
  const ran = await git(dir, ...args);
  assert.ok(ran.ok, ran.output);
  return ran.output.trim();
}

before(async () => {
  here = await open('pipeline');
  // The forge's registry: a registry on loopback.
  const started = (await sh('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::5000', 'registry:2'], here)).match(
    /^[0-9a-f]{64}$/m,
  );
  container = started?.[0] ?? '';
  if (!container) throw new Error('docker run printed no container id');
  registry = (await sh('docker', ['port', container, '5000/tcp'], here)).trim().split('\n')[0] ?? '';
  // The ssh of a deploy: every line it is given runs here, with bash.
  const bin = join(here, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'ssh'),
    '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = -O ] && exit 0; done\nwhile [ "$1" != -- ]; do shift; done; shift\nexec bash -c "$1"\n',
  );
  chmodSync(join(bin, 'ssh'), 0o755);
  env = {
    TURBO_CACHE_DIR: join(here, 'turbo-cache'),
    PLAYWRIGHT_BROWSERS_PATH: BROWSERS,
    IMAGE_PREFIX: `${registry}/acme`,
    CI_STRATEGY: 'github',
    PATH: `${bin}:${process.env.PATH}`,
  };
  port = await freePort();

  const repo = await born(join(here, 'web'), ['repo-turbo'], { tenant: 'acme' });
  await born(join(repo, 'apps', 'web'), ['app-nextjs'], { name: '@acme/web', profile: 'stateless' });
  await born(join(repo, 'e2e', 'web'), ['e2e-playwright'], { app: '@acme/web' });
  // Where the app deploys in staging: the operations repo's inventory, as the plan reads it.
  put(here, {
    'operations/inventory/host_vars/app-host.yml':
      'plexus_deploy_target: ssh://deploy@app-host\nplexus_apps:\n  - name: web\n    environment: staging\n',
  });
  await relock(repo);
  await gitOk(repo, 'add', '-A');
  await gitOk(repo, 'commit', '--no-verify', '-q', '-m', 'born');
  origin = join(here, 'origin.git');
  await gitOk(here, 'clone', '-q', '--bare', repo, origin);
});

after(async () => {
  for (const dir of deployments) await tryRun('docker', ['compose', 'down', '--volumes'], dir);
  if (container) await tryRun('docker', ['rm', '-f', container], here);
  for (const tag of ['web'])
    await tryRun('sh', ['-c', `docker image ls -q '${registry}/acme/${tag}' | xargs -r docker image rm -f`], here);
  await close();
});

let jobs = 0;
/** A fresh clone of the origin at `sha`, its tools installed: the checkout of one job. */
async function checkout(sha: string): Promise<string> {
  const dir = join(here, 'jobs', String(jobs++));
  await gitOk(here, 'clone', '-q', origin, dir);
  await gitOk(dir, 'checkout', '-q', sha);
  await sh('sh', ['-c', 'mise trust -q && mise install -q'], dir);
  return dir;
}

/** A command of a job, which must pass; its output. */
async function step(dir: string, command: string[], extra: Record<string, string> = {}): Promise<string> {
  const [name = '', ...args] = command;
  const ran = await tryRun(name, args, dir, { ...env, ...extra });
  assert.ok(ran.ok, `${command.join(' ')} failed in ${dir}:\n${ran.output}`);
  return ran.output;
}

/** Turbo's summary of a run, `<cached> of <total>`, one per turbo run in the output. */
const summaries = (output: string): [number, number][] =>
  [...output.matchAll(/Cached:\s+(\d+) cached, (\d+) total/g)].map((m) => [Number(m[1]), Number(m[2])]);

interface Leg {
  app: string;
  hash: string;
  suite: string;
  context: string;
  build: boolean;
}

interface Run {
  test: string;
  plan: { legs: Leg[]; deploys: { app: string; host: string; image: string }[]; environment: string };
  build: string;
  e2e: string;
  published: { built: boolean; tags: string[]; digest?: string };
  deployed: { healthy: boolean; unchanged?: boolean; live?: string };
}

/** The pipeline of a push of `sha` to develop: the jobs of on_push, in their order. */
async function pipeline(sha: string): Promise<Run> {
  const ci = { GITHUB_SHA: sha, GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'develop' };
  const testJob = await checkout(sha);
  const test = await step(testJob, ['mise', 'run', 'test']);
  // The test job needs no built app (§ 1.5 of the verbs), a suite's app included.
  assert.equal(existsSync(join(testJob, 'apps', 'web', '.next', 'standalone')), false, 'the test job built the app');

  const planned = await checkout(sha);
  const inventory = join(here, 'operations', 'inventory');
  const planOut = await step(
    planned,
    ['mise', 'exec', CRANE, '--', 'plx-ci', '--json', 'plan', '--deploy', '--inventory', inventory],
    ci,
  );
  const plan = JSON.parse(planOut.slice(planOut.indexOf('{\n')));
  assert.equal(plan.environment, 'staging');
  const [leg] = plan.legs as Leg[];
  assert.ok(leg, planOut);

  const e2eJob = await checkout(sha);
  const build = await step(e2eJob, ['mise', 'run', 'build', leg.app], { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: KEY });
  await step(join(e2eJob, leg.suite), ['mise', 'exec', '--', 'pnpm', 'exec', 'playwright', 'install', 'chromium']);
  const e2e = await step(e2eJob, ['mise', 'run', 'e2e', leg.app]);

  const publishJob = await checkout(sha);
  const publishOut = await step(
    publishJob,
    ['mise', 'exec', CRANE, '--', 'plx-ci', '--json', 'publish', leg.app, leg.hash, sha, '--context', leg.context],
    { ...ci, NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: KEY },
  );
  const published = JSON.parse(publishOut.slice(publishOut.indexOf('{\n')));

  const [target] = plan.deploys;
  assert.ok(target, planOut);
  const deployJob = await checkout(sha);
  // Its name is the compose project's, unique to this run.
  const appDir = join(here, 'stacks', `${basename(here).toLowerCase()}-web`);
  mkdirSync(appDir, { recursive: true });
  if (!deployments.includes(appDir)) deployments.push(appDir);
  // What the platform playbook writes beside the compose file.
  writeFileSync(join(appDir, '.env'), `PLEXUS_LOOPBACK_PORT=${port}\n`);
  const deployOut = await step(deployJob, [
    'mise',
    'exec',
    '--',
    'plx',
    '--json',
    'deploy',
    target.host,
    target.app,
    '--environment',
    'staging',
    '--image',
    target.image,
    '--app-dir',
    appDir,
  ]);
  const deployed = JSON.parse(deployOut.slice(deployOut.indexOf('{\n')));
  return { test, plan, build, e2e, published, deployed };
}

/** The digest the registry holds under `ref`. */
const digestOf = async (ref: string) => (await sh('mise', ['exec', CRANE, '--', 'crane', 'digest', ref], here)).trim();

/** The tasks a Turbo dry run of `task` would run, by id: those whose package has the script. */
async function planned(dir: string, task: string): Promise<string[]> {
  const out = await step(dir, ['mise', 'exec', '--', 'turbo', 'run', task, '--dry=json']);
  const dry = JSON.parse(out.slice(out.indexOf('{')));
  return dry.tasks
    .filter((t: { command: string }) => t.command !== '<NONEXISTENT>')
    .map((t: { taskId: string }) => t.taskId)
    .sort();
}

test('check and test build no app, a suite’s app included, and e2e builds the app before its suite', async () => {
  const dir = await checkout(await gitOk(origin, 'rev-parse', 'HEAD'));
  await step(dir, ['mise', 'run', 'install']);
  for (const task of ['check', 'test']) assert.ok(!(await planned(dir, task)).includes('@acme/web#build'), task);
  assert.deepEqual(await planned(dir, 'e2e'), ['@acme/web#build', '@acme/web-e2e#e2e']);
});

let first: Run;
let firstSha = '';

test('the first run builds the app in its e2e job, publishes its image from that output, and deploys it healthy', async () => {
  firstSha = await gitOk(origin, 'rev-parse', 'HEAD');
  first = await pipeline(firstSha);
  const [leg] = first.plan.legs;
  assert.deepEqual(leg && { ...leg, hash: '' }, {
    app: 'web',
    hash: '',
    runner: 'ubuntu-latest',
    suite: 'e2e/web',
    context: 'output',
    build: true,
  });
  assert.match(first.e2e, /\d+ passed \(/, 'the suite ran');
  assert.equal(first.published.built, true);
  const image = `${registry}/acme/web`;
  const digest = await digestOf(`${image}:build-${leg?.hash}`);
  assert.equal(await digestOf(`${image}:${firstSha}`), digest, 'build-<hash> and the commit are one image');
  assert.equal(first.published.digest, digest);
  assert.deepEqual(first.plan.deploys, [{ app: 'web', host: 'ssh://deploy@app-host', image: `${image}:${firstSha}` }]);
  assert.equal(first.deployed.healthy, true, JSON.stringify(first.deployed));
  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(page.status, 200);
});

test('a second run on the same content runs no task and builds no image, and the deploy leaves the app running', async () => {
  const clone = join(here, 'push-2');
  await gitOk(here, 'clone', '-q', origin, clone);
  await gitOk(clone, 'commit', '--no-verify', '--allow-empty', '-q', '-m', 'the same content again');
  await gitOk(clone, 'push', '-q', 'origin', 'HEAD');
  const sha = await gitOk(clone, 'rev-parse', 'HEAD');
  const again = await pipeline(sha);
  assert.equal(again.plan.legs[0]?.hash, first.plan.legs[0]?.hash);
  assert.equal(again.plan.legs[0]?.build, false, 'the registry holds the image');
  for (const [job, output] of [
    ['test', again.test],
    ['build', again.build],
    ['e2e', again.e2e],
  ] as const) {
    const runs = summaries(output);
    assert.ok(runs.length > 0, `${job}: ${output}`);
    for (const [cached, total] of runs) assert.equal(cached, total, `${job} runs a task:\n${output}`);
  }
  assert.equal(again.published.built, false);
  assert.equal(
    await digestOf(`${registry}/acme/web:${sha}`),
    await digestOf(`${registry}/acme/web:${firstSha}`),
    'the new commit tags the image there',
  );
  assert.equal(again.deployed.healthy, true);
  assert.equal(again.deployed.unchanged, true, JSON.stringify(again.deployed));
});

test('a change to a spec alone runs the suite again, and builds no image and restarts nothing', async () => {
  const clone = join(here, 'push-3');
  await gitOk(here, 'clone', '-q', origin, clone);
  const spec = join(clone, 'e2e', 'web', 'specs', 'home.spec.ts');
  writeFileSync(spec, `${readFileSync(spec, 'utf8')}// a spec edited, and nothing else\n`);
  await gitOk(clone, 'commit', '--no-verify', '-q', '-am', 'a spec alone');
  await gitOk(clone, 'push', '-q', 'origin', 'HEAD');
  const run = await pipeline(await gitOk(clone, 'rev-parse', 'HEAD'));
  assert.equal(run.plan.legs[0]?.hash, first.plan.legs[0]?.hash, 'the build hash did not move');
  assert.equal(run.plan.legs[0]?.build, false);
  for (const [cached, total] of summaries(run.build)) assert.equal(cached, total, run.build);
  assert.match(run.e2e, /\d+ passed \(/, 'the suite ran again');
  assert.equal(run.published.built, false);
  assert.equal(run.deployed.unchanged, true, JSON.stringify(run.deployed));
});
