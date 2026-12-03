// A newborn app repo through the job repo of its on_push.yml: the steps as the
// rendered workflow lists them, read out of the job's own checkout, each run
// here in its order, as a job of the forge (GITHUB_ACTIONS=true) on a push to
// develop. The workflow itself runs only on the forge; what of a step this file
// stands in for:
//
//   actions/checkout         a fresh clone of the repo's origin at the pushed commit
//   jdx/mise-action          mise install, and every later command through mise's environment
//   run                      the command, split on its spaces: plx-ci setup itself, with an `op`
//                            that says its version, as plx-ci setup asks before it installs one, and
//                            reads the vault's items from this file, and the verbs
//   actions/upload-artifact  the files its path finds in the checkout, as the artifact holds them
//
// A step's `if` and the expressions of its environment are the few the
// workflow may hold (packages/lib/src/pipeline.test.ts); any other fails here.
// What setup hands on, its outputs and the environment of the job, the later
// steps get as the forge gives them. The machine is a repo slot of a runner
// host: it names its host's two cache servers and carries their tokens, as the
// slot does, and builds through this machine's Docker, without a BuildKit
// service. The servers are the binaries the role installs, against an S3
// stand-in with the two buckets (caches.ts); the forge's registry is a registry
// on loopback. No step of the rendered job installs Playwright's Chromium: the
// suite's own `e2e` does, into the workspace's shared cache, which stands for
// the cache a repo slot mounts from its host.
//
// The repo has two apps from app-nextjs: `web`, with two E2E suites, and `site`,
// without one. The first run passes every step and pushes each app's image
// under build-<hash> and the commit. A second run on the same content replays
// check, test, build and e2e from the caches and only tags each image with the
// new commit. A run on a machine that names no cache server builds each app
// once, in the step build: e2e and publish replay that build from the job's
// local cache, and the image holds the very directory e2e ran against. Where
// a suite fails, the step after e2e finds in the checkout, at the path it
// names, the failed suite's results under the suite's directory name and
// nothing of the suite that passed, and publish does not run. Needs Docker and
// the network, as the newborns do.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { type Caches, startCaches } from './caches.ts';
import { born, close, freePort, git, open, put, relock, sh, tryRun } from './helpers.ts';

const BROWSERS = join(import.meta.dirname, '..', 'node_modules', '.cache', 'ms-playwright');
/** The app's server-actions key, as the vault holds it: made up. */
const KEY = 'bmV3Ym9ybi1zZXJ2ZXItYWN0aW9ucy1rZXktMzJieXQ=';

let here = '';
let origin = '';
let registry = '';
let container = '';
let caches: Caches | undefined;
/** What every step of a job gets beyond the world's: the forge's variables, the slot's, and where the images go. */
let env: Record<string, string> = {};

/** `git` that must succeed. */
async function gitOk(dir: string, ...args: string[]): Promise<string> {
  const ran = await git(dir, ...args);
  assert.ok(ran.ok, ran.output);
  return ran.output.trim();
}

before(async () => {
  here = await open('pipeline');
  // The forge's registry: one on loopback.
  const limits = ['--cpus', '4', '--memory', '8g', '--pids-limit', '2000'];
  const started = await sh('docker', ['run', '-d', '--rm', ...limits, '-p', '127.0.0.1::5000', 'registry:2'], here);
  container = /^[0-9a-f]{64}$/m.exec(started)?.[0] ?? '';
  if (!container) throw new Error(`docker run printed no container id:\n${started}`);
  registry = (await sh('docker', ['port', container, '5000/tcp'], here)).trim().split('\n')[0] ?? '';
  // The runner host's two caches, each a server with a token of its own.
  caches = await startCaches(here, ['acme-ci-turbo', 'acme-ci-turbo-trusted']);
  const [sharedPort, trustedPort] = [await freePort(), await freePort()];
  await caches.serve('acme-ci-turbo', sharedPort, 'a-shared-token');
  await caches.serve('acme-ci-turbo-trusted', trustedPort, 'a-trusted-token');
  // The vault, as `op read` answers a job: the one item the job repo reads.
  const bin = join(here, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'op'),
    `#!/bin/sh\n[ "$1" = "--version" ] && echo '2.42.0' && exit 0\n[ "$1 $2" = "read op://acme-ci/repo_web/server-actions-key" ] && echo '${KEY}' && exit 0\necho "op: no item $2" >&2\nexit 1\n`,
  );
  chmodSync(join(bin, 'op'), 0o755);
  env = {
    GITHUB_ACTIONS: 'true',
    CI: 'true',
    GITHUB_REPOSITORY: 'acme/web',
    GITHUB_ACTOR: 'a-maintainer',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_NAME: 'develop',
    // A slot of the runner host names its host's servers and carries their tokens.
    PLX_TURBO_SHARED: `http://127.0.0.1:${sharedPort}`,
    PLX_TURBO_SHARED_TOKEN: 'a-shared-token',
    PLX_TURBO_TRUSTED: `http://127.0.0.1:${trustedPort}`,
    PLX_TURBO_TRUSTED_TOKEN: 'a-trusted-token',
    BUILDKIT_HOST: '',
    IMAGE_PREFIX: `${registry}/acme`,
    PLAYWRIGHT_BROWSERS_PATH: BROWSERS,
    PATH: `${bin}:${process.env.PATH}`,
  };

  const repo = await born(join(here, 'web'), ['repo-turbo'], { tenant: 'acme', ci_strategy: 'byom' });
  await born(join(repo, 'apps', 'web'), ['app-nextjs'], { name: '@acme/web', profile: 'stateless' });
  await born(join(repo, 'e2e', 'web'), ['e2e-playwright'], { app: '@acme/web' });
  // A second suite of web: the template names a suite's package after its app, so this one is renamed.
  await born(join(repo, 'e2e', 'web2'), ['e2e-playwright'], { app: '@acme/web' });
  const second = join(repo, 'e2e', 'web2', 'package.json');
  writeFileSync(second, readFileSync(second, 'utf8').replace('"@acme/web-e2e"', '"@acme/web-e2e2"'));
  await born(join(repo, 'apps', 'site'), ['app-nextjs'], { name: '@acme/site', profile: 'stateless' });
  await relock(repo);
  await sh('mise', ['exec', '--', 'pnpm', 'install', '--frozen-lockfile'], repo);
  await gitOk(repo, 'add', '-A');
  await gitOk(repo, 'commit', '--no-verify', '-q', '-m', 'born');
  origin = join(here, 'origin.git');
  await gitOk(here, 'clone', '-q', '--bare', repo, origin);
});

after(async () => {
  if (container) await tryRun('docker', ['rm', '-f', container], here);
  for (const tag of ['web', 'site'])
    await tryRun('sh', ['-c', `docker image ls -q '${registry}/acme/${tag}' | xargs -r docker image rm -f`], here);
  await caches?.stop();
  await close();
});

interface Step {
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, string | number>;
  env?: Record<string, string>;
}

/** What one step did: its conclusion, what it printed, and for an upload the artifact it would make. */
interface Done {
  step: string;
  conclusion: 'success' | 'failure' | 'skipped';
  output: string;
  artifact?: { name: string; files: string[] };
}

/**
 * The files an upload step's path finds in a job's checkout, as the artifact holds them: below the first wildcard,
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

/** The lines `name=value` a step appended to a file of the forge's, as a map. */
const handed = (file: string): Record<string, string> =>
  Object.fromEntries(
    (existsSync(file) ? readFileSync(file, 'utf8') : '')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

let jobs = 0;

/**
 * The job repo of on_push.yml on a push of `sha`, on a machine whose environment is `env` and `machine` over it: its
 * steps as the job's checkout lists them, in their order, each as the forge would run it. A failed step skips the
 * steps after it, except those whose condition holds. `after` is called with each step's name and the job's checkout
 * once the step is done.
 */
async function repoJob(
  sha: string,
  machine: Record<string, string> = {},
  after: (step: string, job: string) => void = () => {},
): Promise<{ job: string; done: Done[]; ok: boolean }> {
  const job = join(here, 'jobs', String(jobs));
  // The runner's own directory, outside the checkout, as the forge's is.
  const temp = join(here, 'runner', String(jobs++));
  const files = { GITHUB_OUTPUT: join(temp, 'output'), GITHUB_ENV: join(temp, 'env') };
  /** The job's environment: the world's, the forge's, and what setup handed on. */
  let jobEnv: Record<string, string> = { ...env, ...machine, GITHUB_SHA: sha, RUNNER_TEMP: temp };
  let outputs: Record<string, string> = {};
  let failed = false;
  let withMise = false;
  const done: Done[] = [];
  const conclusion = (id: string) => done.find((d) => d.step === id)?.conclusion;

  /** The value of one of the expressions a step's environment may hold. */
  const value = (text: string): string => {
    const known: Record<string, string | undefined> = {
      '${{ github.token }}': 'a-job-token',
      '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}': 'a-service-account-token',
    };
    const output = /^\$\{\{ steps\.setup\.outputs\.([\w-]+) \}\}$/.exec(text)?.[1];
    if (output) return outputs[output] ?? '';
    const resolved = known[text];
    if (resolved === undefined) throw new Error(`an expression this file does not stand in for: ${text}`);
    return resolved;
  };
  /** Whether a step runs: by its condition, of the few a workflow may hold, else only where nothing failed. */
  const runs = (step: Step): boolean => {
    if (step.if === undefined) return !failed;
    if (step.if === "${{ failure() && steps.e2e.conclusion == 'failure' }}")
      return failed && conclusion('e2e') === 'failure';
    if (step.if === "${{ always() && steps.setup.outputs.joined == 'true' }}") return outputs.joined === 'true';
    throw new Error(`a condition this file does not stand in for: ${step.if}`);
  };

  // The first step checks the repo out; the steps are read from that checkout, as the forge reads the workflow.
  await gitOk(here, 'clone', '-q', origin, job);
  await gitOk(job, 'checkout', '-q', sha);
  // The team of the caches is owner-repo, from origin's URL (turbow).
  await gitOk(job, 'remote', 'set-url', 'origin', 'https://github.com/acme/web.git');
  mkdirSync(temp, { recursive: true });
  const workflow = parse(readFileSync(join(job, '.github', 'workflows', 'on_push.yml'), 'utf8'));
  const steps: Step[] = workflow.jobs.repo.steps;
  assert.match(steps[0]?.uses ?? '', /^actions\/checkout@/);
  done.push({ step: 'checkout', conclusion: 'success', output: '' });

  for (const step of steps.slice(1)) {
    const name = step.id ?? step.run ?? step.uses ?? '';
    if (!runs(step)) {
      done.push({ step: name, conclusion: 'skipped', output: '' });
      continue;
    }
    let ok = true;
    let output = '';
    let artifact: Done['artifact'];
    if (step.uses?.startsWith('jdx/mise-action@')) {
      const ran = await tryRun('sh', ['-c', 'mise trust -q && mise install -q'], job, jobEnv);
      ({ ok, output } = ran);
      withMise = true;
    } else if (step.uses?.startsWith('actions/upload-artifact@')) {
      const { name: artifactName = '', path = '' } = step.with ?? {};
      artifact = {
        name: String(artifactName).replace('${{ github.run_attempt }}', '1'),
        files: upload(job, String(path)),
      };
    } else if (step.run) {
      assert.ok(withMise, `${step.run} runs before mise`);
      const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, value(v)]));
      const ran = await tryRun('mise', ['exec', '--', ...step.run.split(' ')], job, {
        ...jobEnv,
        ...files,
        ...stepEnv,
      });
      ({ ok, output } = ran);
      if (step.id === 'setup') {
        outputs = handed(files.GITHUB_OUTPUT);
        jobEnv = { ...jobEnv, ...handed(files.GITHUB_ENV) };
      }
    } else throw new Error(`a step this file does not stand in for: ${JSON.stringify(step)}`);
    done.push({ step: name, conclusion: ok ? 'success' : 'failure', output, ...(artifact && { artifact }) });
    after(name, job);
    if (!ok) failed = true;
  }
  return { job, done, ok: !failed };
}

/** What the step `name` of a job did. */
const of = (run: { done: Done[] }, name: string): Done => {
  const found = run.done.find((d) => d.step === name);
  assert.ok(found, `no step ${name}: ${run.done.map((d) => d.step).join(', ')}`);
  return found;
};

/** Turbo's summary of a run, `<cached> of <total>`, one per turbo run in the output. */
const summaries = (output: string): [number, number][] =>
  [...output.matchAll(/Cached:\s+(\d+) cached, (\d+) total/g)].map((m) => [Number(m[1]), Number(m[2])]);

/** The digest the registry holds under `ref`. */
const digestOf = async (ref: string) =>
  JSON.parse(
    await sh('docker', ['buildx', 'imagetools', 'inspect', '--format', '{{json .Manifest}}', ref], here, {
      DOCKER_CONFIG: join(here, 'docker-config'),
    }),
  ).digest as string;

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

const VERBS = ['mise run test', 'mise run build', 'mise run e2e'];
let firstSha = '';
const hashes: Record<string, string> = {};

test('the first run passes every step of the job repo, setup handing the key on, and pushes each app’s image under build-<hash> and the commit', async () => {
  put(here, { 'docker-config/config.json': {} });
  firstSha = await gitOk(origin, 'rev-parse', 'HEAD');
  const run = await repoJob(firstSha);
  const failure = run.done.find((d) => d.conclusion === 'failure');
  assert.ok(run.ok, `${failure?.step} failed:\n${failure?.output}`);
  assert.deepEqual(
    run.done.map((d) => [d.step, d.conclusion]),
    [
      ['checkout', 'success'],
      ['jdx/mise-action@7e2b3c3d1450331892809a84e22e30e3f52c1e92', 'success'],
      ['setup', 'success'],
      ['mise run test', 'success'],
      ['mise run build', 'success'],
      ['e2e', 'success'],
      ['actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9', 'skipped'],
      ['mise run publish', 'success'],
    ],
  );
  assert.match(of(run, 'e2e').output, /\d+ passed \(/, 'the suites ran');
  const publish = of(run, 'mise run publish').output;
  for (const app of ['web', 'site']) {
    const image = `${registry}/acme/${app}`;
    const hash = new RegExp(`${image}:build-(\\w+) is missing, building it`).exec(publish)?.[1];
    assert.ok(hash, `${app} was not built:\n${publish}`);
    hashes[app] = hash;
    assert.equal(await digestOf(`${image}:${firstSha}`), await digestOf(`${image}:build-${hash}`), app);
  }
  // The key the vault holds reached the build, through setup's output alone, and lies in the output it left.
  const manifest = join(run.job, 'apps', 'web', '.next', 'standalone', 'apps', 'web', '.next', 'server');
  assert.equal(JSON.parse(readFileSync(join(manifest, 'server-reference-manifest.json'), 'utf8')).encryptionKey, KEY);
});

test('a second run on the same content replays check, test, build and e2e, and only tags each image with its commit', async () => {
  const sha = await push('push-2', () => {});
  const run = await repoJob(sha);
  const failure = run.done.find((d) => d.conclusion === 'failure');
  assert.ok(run.ok, `${failure?.step} failed:\n${failure?.output}`);
  for (const verb of VERBS) {
    const output = of(run, verb === 'mise run e2e' ? 'e2e' : verb).output;
    const runs = summaries(output);
    assert.ok(runs.length > 0, `${verb}:\n${output}`);
    for (const [cached, total] of runs) assert.equal(cached, total, `${verb} ran a task:\n${output}`);
  }
  assert.equal(summaries(of(run, 'mise run test').output).length, 2, 'test runs check first');
  const publish = of(run, 'mise run publish').output;
  assert.doesNotMatch(publish, /building it|buildx build/);
  for (const app of ['web', 'site']) {
    const image = `${registry}/acme/${app}`;
    assert.match(publish, new RegExp(`${image}:build-${hashes[app]} is there already, tagging it ${sha}`));
    assert.equal(await digestOf(`${image}:${sha}`), await digestOf(`${image}:${firstSha}`), app);
  }
});

/**
 * Turbo's line for a task it runs, in a job of the forge as a group of the log, with the hash it runs under: a miss,
 * or where Turbo has no cache at all a bypass.
 */
const executed = (task: string) =>
  new RegExp(`(?:${task}: |::group::${task}\\n)cache (?:miss,|bypass, force) executing (\\w+)`, 'g');

test('on a machine that names no cache server, the step build builds each app once, and e2e and publish replay that build, which the image is made from', async () => {
  // A source file of web's own moves its hash, so that the registry has no image of it yet; site's stays.
  const sha = await push('push-uncached', (dir) => {
    put(dir, { 'apps/web/src/uncached.ts': "export const uncached = 'a job without a cache server';\n" });
  });
  // A file planted in web's build output after the step build: a build of Next empties its output directory first,
  // and a replay restores the cached files over it, so the file is still there where nothing built web again. Neither
  // BUILD_ID, the hash, nor Next's preview keys, which a build in one checkout reuses, would tell two builds apart.
  const outputDir = join('apps', 'web', '.next', 'standalone', 'apps', 'web');
  const planted = `planted after the step build of ${sha}`;
  const kept: Record<string, boolean> = {};
  const run = await repoJob(
    sha,
    { PLX_TURBO_SHARED: '', PLX_TURBO_SHARED_TOKEN: '', PLX_TURBO_TRUSTED: '', PLX_TURBO_TRUSTED_TOKEN: '' },
    (step, job) => {
      const file = join(job, outputDir, 'planted.txt');
      if (step === 'mise run build') writeFileSync(file, planted);
      if (step === 'e2e' || step === 'mise run publish')
        kept[step] = existsSync(file) && readFileSync(file, 'utf8') === planted;
    },
  );
  const failure = run.done.find((d) => d.conclusion === 'failure');
  assert.ok(run.ok, `${failure?.step} failed:\n${failure?.output}`);
  const build = of(run, 'mise run build').output;
  const web = [...build.matchAll(executed('@acme/web:build'))].map((m) => m[1]);
  assert.equal(web.length, 1, build);
  assert.equal([...build.matchAll(executed('@acme/site:build'))].length, 1, build);
  for (const step of ['e2e', 'mise run publish']) {
    const output = of(run, step).output;
    assert.match(output, /@acme\/web:build/, `${step} asks for web's build`);
    const again = [...output.matchAll(executed('@acme/\\w+:build'))].map((m) => m[0]);
    assert.deepEqual(again, [], `${step} built again:\n${output}`);
  }
  const publish = of(run, 'mise run publish').output;
  assert.match(publish, new RegExp(`${registry}/acme/web:build-${web[0]} is missing, building it`), publish);
  assert.match(publish, new RegExp(`${registry}/acme/site:build-${hashes.site} is there already, tagging it ${sha}`));
  // The directory e2e ran against is the one the step build made, and the image holds that directory.
  assert.deepEqual(kept, { e2e: true, 'mise run publish': true });
  const cat = ['run', '--rm', '-q', '--network', 'none', '--entrypoint', 'cat', `${registry}/acme/web:${sha}`];
  assert.equal(await sh('docker', [...cat, '/repo/apps/web/planted.txt'], here), planted);
});

test('where a suite fails, the step after e2e keeps that suite’s results alone, and publish does not run', async () => {
  const sha = await push('push-3', (dir) => {
    put(dir, {
      'e2e/web2/specs/fails.spec.ts': `import { expect, test } from '@playwright/test';\n\ntest('the second suite of web fails', async ({ page }) => {\n  await page.goto('/');\n  await expect(page.getByRole('heading', { level: 1 })).toHaveText('not the name of the app');\n});\n`,
    });
  });
  const run = await repoJob(sha);
  assert.equal(run.ok, false);
  const e2e = of(run, 'e2e');
  assert.equal(e2e.conclusion, 'failure', e2e.output);
  assert.match(e2e.output, /\d+ failed/);
  const kept = of(run, 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
  assert.equal(kept.conclusion, 'success');
  assert.equal(kept.artifact?.name, 'e2e-attempt-1');
  // Only the failed suite's results, under its directory name; what the passed suite of web left is hidden.
  assert.ok((kept.artifact?.files.length ?? 0) > 0, 'nothing to keep');
  for (const file of kept.artifact?.files ?? []) assert.ok(file.startsWith('web2/test-results/'), file);
  assert.equal(of(run, 'mise run publish').conclusion, 'skipped');
});
