// A newborn app repo through its pipeline: the commands the jobs of its
// workflows call (_check.yml, _e2e.yml, _publish-deploy.yml and _deploy.yml),
// in the order the jobs run and each job from a fresh clone of the repo's
// origin, with its tools installed as a job installs them, and each as a job
// of the forge (GITHUB_ACTIONS=true) with the one cache server its job starts.
// The workflows themselves run only on the forge; what of them this file
// stands in for:
//
//   test      mise run test, with the shared cache
//   plan      plx-ci plan --deploy, in the repo's mise environment, with crane,
//             asking the trusted cache which large jobs have work
//   e2e       per app the plan gives a large job: mise run build <app>, the
//             suite's Chromium, mise run e2e <app>, with the trusted cache
//   publish   per app: plx-ci publish <app> <hash> <sha> --context <context>,
//             with the trusted cache, without BUILDKIT_HOST, so through this
//             machine's Docker, into a registry on loopback
//   deploy    per deploy: plx deploy, over an ssh that runs each line here with
//             bash, into a directory standing in for the host's /opt/stacks, with
//             this machine's Docker
//
// The caches are the cache servers the step turbo-cache starts, against an S3
// stand-in with the two buckets (caches.ts). The repo has two apps from
// app-nextjs: `web`, with two E2E suites, and `site`, without one. The first
// run gives both a large job, publishes each image from a restore of the
// output its large job built, and deploys `web` healthy. A second run on the
// same content gives no app a large job, builds no image, and leaves `web`
// running; the plan's requests to the trusted server are HEAD requests only.
// A change to a spec alone gives exactly `web` a large job, which runs its
// suites and no build, and publish builds no image; so does a change to a spec
// of its second suite alone. A change to `site` alone
// gives exactly `site` a large job, and publish builds its image. Where a suite
// fails, its large job fails and the run publishes nothing; the step that keeps
// the results, which runs on the forge only after the E2E step failed (its
// shape is packages/lib/src/pipeline.test.ts's), finds in that job's checkout,
// at the path it names, the results of the failed suites and no other, under
// the suite's directory name, in one artifact per app: for `web`, whose second
// suite fails, and for `site`, given one suite that fails. Needs Docker and the
// network, as the newborns do.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { after, before, test } from 'node:test';
import { artifactMethods, type Caches, startCaches } from './caches.ts';
import { born, close, freePort, git, open, put, relock, sh, tryRun } from './helpers.ts';

/** The step of _e2e.yml's large job that keeps a failed suite's results: its artifact's name and its path, as written. */
function uploadStep(): { name: string; path: string } {
  const workflow = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', '_e2e.yml'), 'utf8');
  const step = /^ {6}- name: .*\n(?: {8}.*\n)*? {8}uses: actions\/upload-artifact@.*\n((?: {8,}.*\n)*)/m.exec(
    workflow,
  )?.[1];
  const value = (key: string) => new RegExp(`^ {10}${key}: (.*)$`, 'm').exec(step ?? '')?.[1] ?? '';
  return { name: value('name'), path: value('path') };
}

/**
 * The files the upload step's path finds in a job's checkout, as the artifact holds them: below the first wildcard,
 * hidden files and the files in hidden directories left out, as the action leaves them out by default.
 */
function upload(job: string, path: string): string[] {
  assert.match(path, /^[^*]+\/\*\/[^*]+$/, `the upload step's path, ${path}, is no directory per suite`);
  const [base = '', below = ''] = path.split('/*/');
  const found: string[] = [];
  const walk = (dir: string, at: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) walk(join(dir, entry.name), `${at}${entry.name}/`);
      else found.push(`${at}${entry.name}`);
    }
  };
  for (const suite of readdirSync(join(job, base))) {
    const results = join(job, base, suite, below);
    if (existsSync(results)) walk(results, `${suite}/${below.replace(/\/?$/, '/')}`);
  }
  return found.sort();
}

const BROWSERS = join(import.meta.dirname, '..', 'node_modules', '.cache', 'ms-playwright');
/** The app's server-actions key, as the vault would hand it to a build: made up. */
const KEY = 'bmV3Ym9ybi1zZXJ2ZXItYWN0aW9ucy1rZXktMzJieXQ=';
const CRANE = 'crane@0.22.1';

let here = '';
let origin = '';
let registry = '';
let container = '';
let port = 0;
let caches: Caches | undefined;
/** Every job's environment beyond the world's: a job of the forge, and where the images go. */
let env: Record<string, string> = {};
/** What the step announces in a job that starts the shared cache, and in one that starts the trusted cache. */
let shared: Record<string, string> = {};
let trusted: Record<string, string> = {};
/** The trusted server's log. */
let trustedLog: string[] = [];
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
  // The two caches, each a server with a token of its own, as the step starts them in a job.
  caches = await startCaches(here, ['acme-ci-turbo', 'acme-ci-turbo-trusted']);
  const [sharedPort, trustedPort] = [await freePort(), await freePort()];
  await caches.serve('acme-ci-turbo', sharedPort, 'a-shared-token');
  trustedLog = await caches.serve('acme-ci-turbo-trusted', trustedPort, 'a-trusted-token');
  shared = { PLX_TURBO_SHARED: `http://127.0.0.1:${sharedPort}`, PLX_TURBO_SHARED_TOKEN: 'a-shared-token' };
  trusted = { PLX_TURBO_TRUSTED: `http://127.0.0.1:${trustedPort}`, PLX_TURBO_TRUSTED_TOKEN: 'a-trusted-token' };
  // The ssh of a deploy: every line it is given runs here, with bash.
  const bin = join(here, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'ssh'),
    '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = -O ] && exit 0; done\nwhile [ "$1" != -- ]; do shift; done; shift\nexec bash -c "$1"\n',
  );
  chmodSync(join(bin, 'ssh'), 0o755);
  env = {
    GITHUB_ACTIONS: 'true',
    // A job announces only the cache it starts.
    PLX_TURBO_SHARED: '',
    PLX_TURBO_TRUSTED: '',
    PLAYWRIGHT_BROWSERS_PATH: BROWSERS,
    IMAGE_PREFIX: `${registry}/acme`,
    BUILDKIT_HOST: '',
    PATH: `${bin}:${process.env.PATH}`,
  };
  port = await freePort();

  const repo = await born(join(here, 'web'), ['repo-turbo'], { tenant: 'acme' });
  await born(join(repo, 'apps', 'web'), ['app-nextjs'], { name: '@acme/web', profile: 'stateless' });
  await born(join(repo, 'e2e', 'web'), ['e2e-playwright'], { app: '@acme/web' });
  // A second suite of web: the template names a suite's package after its app, so this one is renamed.
  await born(join(repo, 'e2e', 'web2'), ['e2e-playwright'], { app: '@acme/web' });
  const second = join(repo, 'e2e', 'web2', 'package.json');
  writeFileSync(second, readFileSync(second, 'utf8').replace('"@acme/web-e2e"', '"@acme/web-e2e2"'));
  await born(join(repo, 'apps', 'site'), ['app-nextjs'], { name: '@acme/site', profile: 'stateless' });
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
  for (const tag of ['web', 'site'])
    await tryRun('sh', ['-c', `docker image ls -q '${registry}/acme/${tag}' | xargs -r docker image rm -f`], here);
  await caches?.stop();
  await close();
});

let jobs = 0;
/** A fresh clone of the origin at `sha`, named as the forge's repo, its tools installed: the checkout of one job. */
async function checkout(sha: string): Promise<string> {
  const dir = join(here, 'jobs', String(jobs++));
  await gitOk(here, 'clone', '-q', origin, dir);
  await gitOk(dir, 'checkout', '-q', sha);
  // The team of the caches is owner-repo, from origin's URL (turbow).
  await gitOk(dir, 'remote', 'set-url', 'origin', 'https://github.com/acme/web.git');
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

/** The tasks a Turbo dry run of `task` would run, by id: those whose package has the script. */
async function planned(dir: string, task: string): Promise<string[]> {
  const out = await step(dir, ['mise', 'exec', '--', 'turbo', 'run', task, '--dry=json'], shared);
  const dry = JSON.parse(out.slice(out.indexOf('{')));
  return dry.tasks
    .filter((t: { command: string }) => t.command !== '<NONEXISTENT>')
    .map((t: { taskId: string }) => t.taskId)
    .sort();
}

interface Leg {
  app: string;
  hash: string;
  suites: string[];
  context: string;
  build: boolean;
  large: boolean;
}

interface Run {
  test: string;
  plan: { legs: Leg[]; deploys: { app: string; host: string; image: string }[]; environment: string };
  /** The methods of the plan's requests to the trusted server's artifacts. */
  asked: string[];
  /** The output of each large job, by app; where its E2E step failed, the artifact its upload step would make. */
  large: Record<string, { build: string; e2e: string; failed: boolean; artifact?: { name: string; files: string[] } }>;
  published: Record<string, { built: boolean; tags: string[]; digest?: string }>;
  deployed: { healthy: boolean; unchanged?: boolean; live?: string };
}

/**
 * The pipeline of a push of `sha` to develop: the jobs of on_push, in their order. With `failing`, a large job may
 * fail, and the run ends after the large jobs, since publish needs them all; otherwise every job must pass.
 */
async function pipeline(sha: string, failing = false): Promise<Run> {
  const ci = { GITHUB_SHA: sha, GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'develop' };
  const testJob = await checkout(sha);
  const test = await step(testJob, ['mise', 'run', 'test'], shared);
  // The test job needs no built app (§ 1.5 of the verbs), a suite's app included.
  assert.equal(existsSync(join(testJob, 'apps', 'web', '.next', 'standalone')), false, 'the test job built the app');

  const planned = await checkout(sha);
  const inventory = join(here, 'operations', 'inventory');
  const before = trustedLog.length;
  const planOut = await step(
    planned,
    ['mise', 'exec', CRANE, '--', 'plx-ci', '--json', 'plan', '--deploy', '--inventory', inventory],
    { ...ci, ...trusted },
  );
  const asked = artifactMethods(trustedLog.slice(before));
  const plan = JSON.parse(planOut.slice(planOut.indexOf('{\n')));
  assert.equal(plan.environment, 'staging');

  const large: Run['large'] = {};
  for (const leg of (plan.legs as Leg[]).filter((l) => l.large)) {
    const job = await checkout(sha);
    const build = await step(job, ['mise', 'run', 'build', leg.app], {
      ...trusted,
      NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: KEY,
    });
    for (const suite of leg.suites)
      await step(join(job, suite), ['mise', 'exec', '--', 'pnpm', 'exec', 'playwright', 'install', 'chromium']);
    const ran = await tryRun('mise', ['run', 'e2e', leg.app], job, { ...env, ...trusted });
    assert.ok(ran.ok || failing, `mise run e2e ${leg.app} failed in ${job}:\n${ran.output}`);
    // The upload step, which on the forge runs after a failed E2E step alone; matrix.app is the leg's, the attempt the first.
    const keep = uploadStep();
    const artifact = ran.ok
      ? undefined
      : {
          name: keep.name.replace('${{ matrix.app }}', leg.app).replace('${{ github.run_attempt }}', '1'),
          files: upload(job, keep.path),
        };
    large[leg.app] = { build, e2e: ran.output, failed: !ran.ok, artifact };
  }
  if (Object.values(large).some((job) => job.failed))
    return { test, plan, asked, large, published: {}, deployed: { healthy: false } };

  const published: Run['published'] = {};
  for (const leg of plan.legs as Leg[]) {
    const job = await checkout(sha);
    const out = await step(
      job,
      ['mise', 'exec', CRANE, '--', 'plx-ci', '--json', 'publish', leg.app, leg.hash, sha, '--context', leg.context],
      { ...ci, ...(leg.build && leg.context === 'output' ? trusted : {}), NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: KEY },
    );
    published[leg.app] = JSON.parse(out.slice(out.indexOf('{\n')));
  }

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
  return { test, plan, asked, large, published, deployed };
}

/** The digest the registry holds under `ref`. */
const digestOf = async (ref: string) => (await sh('mise', ['exec', CRANE, '--', 'crane', 'digest', ref], here)).trim();

/** The apps the plan gave a large job. */
const withJob = (run: Run) => run.plan.legs.filter((l) => l.large).map((l) => l.app);

/** Commits `edit` to a clone of the origin and pushes it; the new commit. */
async function push(name: string, edit: (dir: string) => void | Promise<void>): Promise<string> {
  const clone = join(here, name);
  await gitOk(here, 'clone', '-q', origin, clone);
  await edit(clone);
  await gitOk(clone, 'add', '-A');
  await gitOk(clone, 'commit', '--no-verify', '--allow-empty', '-q', '-m', name);
  await gitOk(clone, 'push', '-q', 'origin', 'HEAD');
  return gitOk(clone, 'rev-parse', 'HEAD');
}

test('check and test build no app, a suite’s app included, and e2e builds the app before its suite', async () => {
  const dir = await checkout(await gitOk(origin, 'rev-parse', 'HEAD'));
  await step(dir, ['mise', 'run', 'install']);
  for (const task of ['check', 'test']) assert.ok(!(await planned(dir, task)).includes('@acme/web#build'), task);
  assert.deepEqual(await planned(dir, 'e2e'), ['@acme/web#build', '@acme/web-e2e#e2e', '@acme/web-e2e2#e2e']);
});

let first: Run;
let firstSha = '';

test('the first run gives both apps a large job, publishes each image from the output it built, and deploys web healthy', async () => {
  firstSha = await gitOk(origin, 'rev-parse', 'HEAD');
  first = await pipeline(firstSha);
  assert.deepEqual(withJob(first), ['site', 'web']);
  const web = first.plan.legs.find((l) => l.app === 'web');
  assert.deepEqual(web && { ...web, hash: '' }, {
    app: 'web',
    hash: '',
    runner: 'ubuntu-latest',
    suites: ['e2e/web', 'e2e/web2'],
    context: 'output',
    build: true,
    large: true,
  });
  assert.match(first.large.web?.e2e ?? '', /\d+ passed \(/, 'the suite ran');
  for (const app of ['web', 'site']) {
    assert.equal(first.published[app]?.built, true, app);
    const image = `${registry}/acme/${app}`;
    const hash = first.plan.legs.find((l) => l.app === app)?.hash;
    const digest = await digestOf(`${image}:build-${hash}`);
    assert.equal(await digestOf(`${image}:${firstSha}`), digest, `${app}: build-<hash> and the commit are one image`);
    assert.equal(first.published[app]?.digest, digest);
  }
  assert.deepEqual(first.plan.deploys, [
    { app: 'web', host: 'ssh://deploy@app-host', image: `${registry}/acme/web:${firstSha}` },
  ]);
  assert.equal(first.deployed.healthy, true, JSON.stringify(first.deployed));
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  // The plan only asks: HEAD requests, no artifact read or written.
  assert.ok(first.asked.length > 0, 'the plan asked the trusted server');
  assert.deepEqual([...new Set(first.asked)], ['HEAD']);
});

test('a second run on the same content gives no app a large job, runs no task and builds no image, and the deploy leaves web running', async () => {
  const sha = await push('push-2', () => {});
  const again = await pipeline(sha);
  assert.deepEqual(withJob(again), []);
  assert.deepEqual([...new Set(again.asked)], ['HEAD']);
  const runs = summaries(again.test);
  assert.ok(runs.length > 0, again.test);
  for (const [cached, total] of runs) assert.equal(cached, total, `the test job runs a task:\n${again.test}`);
  for (const app of ['web', 'site']) assert.equal(again.published[app]?.built, false, app);
  assert.equal(
    await digestOf(`${registry}/acme/web:${sha}`),
    await digestOf(`${registry}/acme/web:${firstSha}`),
    'the new commit tags the image there',
  );
  assert.equal(again.deployed.healthy, true);
  assert.equal(again.deployed.unchanged, true, JSON.stringify(again.deployed));
});

test('a change to a spec alone gives exactly web a large job, which runs its suite and no build, and builds no image', async () => {
  const sha = await push('push-3', (dir) => {
    const spec = join(dir, 'e2e', 'web', 'specs', 'home.spec.ts');
    writeFileSync(spec, `${readFileSync(spec, 'utf8')}// a spec edited, and nothing else\n`);
  });
  const run = await pipeline(sha);
  assert.deepEqual(withJob(run), ['web']);
  assert.equal(run.plan.legs.find((l) => l.app === 'web')?.hash, first.plan.legs.find((l) => l.app === 'web')?.hash);
  for (const [cached, total] of summaries(run.large.web?.build ?? ''))
    assert.equal(cached, total, run.large.web?.build);
  assert.match(run.large.web?.e2e ?? '', /\d+ passed \(/, 'the suite ran again');
  for (const app of ['web', 'site']) assert.equal(run.published[app]?.built, false, app);
  assert.equal(run.deployed.unchanged, true, JSON.stringify(run.deployed));
});

test('a change to site alone gives exactly site a large job, and publish builds its image', async () => {
  const sha = await push('push-4', (dir) => {
    const page = join(dir, 'apps', 'site', 'src', 'app', 'page.tsx');
    writeFileSync(page, `${readFileSync(page, 'utf8')}// site edited, and nothing else\n`);
  });
  const run = await pipeline(sha);
  assert.deepEqual(withJob(run), ['site']);
  assert.equal(run.published.site?.built, true);
  assert.equal(run.published.web?.built, false);
  assert.equal(run.deployed.unchanged, true, JSON.stringify(run.deployed));
});

test('a change to a spec of web’s second suite alone gives web a large job, which runs both suites', async () => {
  const sha = await push('push-5', (dir) => {
    const spec = join(dir, 'e2e', 'web2', 'specs', 'home.spec.ts');
    writeFileSync(spec, `${readFileSync(spec, 'utf8')}// the second suite's spec edited, and nothing else\n`);
  });
  const run = await pipeline(sha);
  assert.deepEqual(withJob(run), ['web']);
  assert.equal([...(run.large.web?.e2e ?? '').matchAll(/\d+ passed \(/g)].length, 2, 'both suites ran');
  for (const app of ['web', 'site']) assert.equal(run.published[app]?.built, false, app);
  assert.equal(run.deployed.unchanged, true, JSON.stringify(run.deployed));
});

test('a failed suite fails its large job, which keeps the failed suites’ results, one artifact per app, and nothing is published', async () => {
  /** A spec that fails, as its suite's own. */
  const failing = (what: string) =>
    `import { expect, test } from '@playwright/test';\n\ntest('${what}', async ({ page }) => {\n  await page.goto('/');\n  await expect(page.getByRole('heading', { level: 1 })).toHaveText('not the name of the app');\n});\n`;
  const sha = await push('push-6', async (dir) => {
    put(dir, { 'e2e/web2/specs/fails.spec.ts': failing('the second suite of web fails') });
    // site's first suite, which fails.
    await born(join(dir, 'e2e', 'site'), ['e2e-playwright'], { app: '@acme/site' });
    put(dir, { 'e2e/site/specs/fails.spec.ts': failing('the suite of site fails') });
    await relock(dir);
  });
  const run = await pipeline(sha, true);
  assert.deepEqual(withJob(run), ['site', 'web']);
  assert.deepEqual(run.published, {}, 'publish needs every large job');
  const { name, path } = uploadStep();
  assert.equal(path, 'e2e/*/test-results/');
  for (const [app, suite] of [
    ['web', 'web2'],
    ['site', 'site'],
  ] as const) {
    const job = run.large[app];
    assert.equal(job?.failed, true, `${app}: ${job?.e2e}`);
    assert.match(job?.e2e ?? '', /\d+ failed/, app);
    const artifact = job?.artifact;
    assert.equal(artifact?.name, `e2e-${app}-attempt-1`, name);
    // Only the failed suite's results, under its directory name; what the passed suite of web left is hidden.
    assert.ok((artifact?.files.length ?? 0) > 0, `${app}: nothing to keep`);
    for (const file of artifact?.files ?? []) assert.ok(file.startsWith(`${suite}/test-results/`), `${app}: ${file}`);
  }
});
