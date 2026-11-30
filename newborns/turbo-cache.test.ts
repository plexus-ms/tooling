// A newborn app repo with Turbo's two remote caches (repo-turbo's turbow, and
// the step .github/actions/turbo-cache of this repo), against a real cache
// server and an S3 stand-in. The stand-in is RustFS in a container, published
// on a free loopback port, with the tenant acme's two buckets; the server is
// the binary the step's action starts, fetched at the commit the step pins.
//
// On a developer's machine (outside a job of the forge, whatever CI says), with
// the shared server running without a token as a developer runs it: `mise
// test` writes the shared bucket under the team acme-web, and a second clone,
// by another remote form of the same repo, hits every task; `mise build` and
// `mise e2e` use the shared server too. With a Turbo login and a linked repo
// but no server, no verb sends a request anywhere.
// In a job of the forge (GITHUB_ACTIONS=true), run as a job runs the step: its
// scripts plan and announce around the server, which is started with the
// environment the step gives the action, and the vault's read stood in for by
// the stand-in's keys. With the trusted server, `build` and `e2e` write the
// trusted bucket and the shared server sees no request; `check` and `test` find
// no shared server in that job and run without one. With both servers in one
// checkout, a build after a test reads nothing of the local cache the test
// filled. Where the tenant has no bucket the verbs run without a remote cache;
// without the step `build` fails. Every case sets or unsets GITHUB_ACTIONS
// itself. Needs Docker and the network, as the newborns do.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { awaitingDoctor, born, close, freePort, open, put, relock, sh, tryRun } from './helpers.ts';

const WORKSPACE = join(import.meta.dirname, '..');
const STEP = join(WORKSPACE, '.github', 'actions', 'turbo-cache');
const RUSTFS = 'rustfs/rustfs:1.0.5';
const KEY = 'newborn-access';
const SECRET = 'newborn-secret-not-a-real-one';
const SHARED_BUCKET = 'acme-ci-turbo';
const TRUSTED_BUCKET = 'acme-ci-turbo-trusted';

let here = '';
let container = '';
let s3 = '';
let binary = '';
const servers: { child: ChildProcess; log: string[] }[] = [];

/** Waits until `url` answers 200, or throws after a minute. */
async function answers(url: string): Promise<void> {
  const until = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    if (Date.now() > until) throw new Error(`${url} did not answer`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** One S3 call to the stand-in, signed by curl. */
const s3call = (method: string, path: string) =>
  sh(
    'curl',
    ['-fsS', '-X', method, '--aws-sigv4', 'aws:amz:us-east-1:s3', '--user', `${KEY}:${SECRET}`, `${s3}/${path}`],
    here,
  );

/** The keys of a bucket below a team, as the server writes them: `<team>/<hash>`. */
async function keys(bucket: string, team = 'acme-web'): Promise<string[]> {
  const xml = await s3call('GET', `${bucket}?list-type=2&prefix=${team}/`);
  return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1] ?? '');
}

/** The server's binary for this machine, at the commit of the action the step pins. */
async function fetchServer(): Promise<string> {
  const step = readFileSync(join(STEP, 'action.yml'), 'utf8');
  const sha = /uses: brunojppb\/turbo-cache-server@([0-9a-f]{40})/.exec(step)?.[1];
  if (!sha) throw new Error('the step pins no brunojppb/turbo-cache-server by commit');
  // The names the action's own action/util.mjs picks.
  const name = platform() === 'darwin' ? `decay-darwin-${arch()}` : `decay-${arch()}`;
  const answer = await fetch(`https://raw.githubusercontent.com/brunojppb/turbo-cache-server/${sha}/action/${name}`);
  if (!answer.ok) throw new Error(`no server binary ${name} at ${sha}: ${answer.status}`);
  const path = join(here, name);
  writeFileSync(path, Buffer.from(await answer.arrayBuffer()));
  chmodSync(path, 0o755);
  return path;
}

/**
 * A cache server for `bucket` on `port`, from an empty environment and an empty
 * directory, so that no TURBO_TOKEN reaches it but `token`; its log is kept.
 */
async function serve(bucket: string, port: number, token?: string): Promise<string[]> {
  const cwd = join(here, `server-${port}`);
  mkdirSync(cwd);
  const child = spawn(binary, [], {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: '/usr/bin:/bin',
      OTEL_SDK_DISABLED: 'true',
      PORT: String(port),
      S3_ENDPOINT: s3,
      S3_REGION: 'us-east-1',
      S3_BUCKET_NAME: bucket,
      S3_ACCESS_KEY: KEY,
      S3_SECRET_KEY: SECRET,
      S3_USE_PATH_STYLE: 'true',
      ...(token ? { TURBO_TOKEN: token } : {}),
    },
  });
  const log: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => log.push(...chunk.toString().split('\n').filter(Boolean)));
  child.stderr?.on('data', (chunk: Buffer) => log.push(...chunk.toString().split('\n').filter(Boolean)));
  servers.push({ child, log });
  await answers(`http://127.0.0.1:${port}/management/health`);
  return log;
}

/** The artifact requests of a server's log. */
const requests = (log: string[]) => log.filter((line) => line.includes('/v8/artifacts'));

before(async () => {
  here = await open('turbo-cache');
  // The container's id, the one line of its kind: a first run pulls the image and prints its progress too.
  const started = (
    await sh(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '-p',
        '127.0.0.1::9000',
        '-e',
        `RUSTFS_ACCESS_KEY=${KEY}`,
        '-e',
        `RUSTFS_SECRET_KEY=${SECRET}`,
        RUSTFS,
      ],
      here,
    )
  ).match(/^[0-9a-f]{64}$/m);
  container = started?.[0] ?? '';
  if (!container) throw new Error('docker run printed no container id');
  const published = (await sh('docker', ['port', container, '9000/tcp'], here)).trim().split('\n')[0] ?? '';
  s3 = `http://${published}`;
  const until = Date.now() + 60_000;
  const listing = ['-fsS', '-o', '/dev/null', '--aws-sigv4', 'aws:amz:us-east-1:s3', '--user', `${KEY}:${SECRET}`];
  while ((await tryRun('curl', [...listing, `${s3}/`], here)).ok === false) {
    if (Date.now() > until) throw new Error(`the S3 stand-in at ${s3} did not come up`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await s3call('PUT', SHARED_BUCKET);
  await s3call('PUT', TRUSTED_BUCKET);
  binary = await fetchServer();
});

after(async () => {
  for (const { child } of servers)
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {}
  if (container) await tryRun('docker', ['rm', '-f', container], here);
  await close();
});

/** git with an identity and no signing, as a newborn has neither. */
const git = (dir: string, ...args: string[]) =>
  sh(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'user.name=newborn', '-c', 'user.email=newborn@example.invalid', ...args],
    dir,
  );

/** A fresh clone of `from`, its origin at `remote`, with its tools installed: what a checkout on another machine is. */
async function clone(from: string, name: string, remote: string): Promise<string> {
  const dir = join(here, name);
  await git(here, 'clone', '-q', from, dir);
  await git(dir, 'remote', 'set-url', 'origin', remote);
  await sh('sh', ['-c', 'mise trust && mise install'], dir);
  return dir;
}

/** `mise run <task>` in `dir` with `env`, which must pass; its output. */
async function verb(dir: string, task: string, env: Record<string, string>): Promise<string> {
  const ran = await tryRun('mise', ['run', task], dir, env);
  if (!ran.ok) throw new Error(`mise run ${task} failed in ${dir}:\n${ran.output}`);
  return ran.output;
}

/** The lines `KEY=value` a step wrote to a file of the runner's, GITHUB_OUTPUT or GITHUB_ENV. */
const pairs = (file: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

let runs = 0;
/** One phase of the step's script, as its action runs it: `env` and the runner's files; what it wrote to each. */
async function step(phase: string, env: Record<string, string>) {
  const n = runs++;
  const output = join(here, `github-output-${n}`);
  const githubEnv = join(here, `github-env-${n}`);
  writeFileSync(output, '');
  writeFileSync(githubEnv, '');
  const ran = await tryRun('bash', [join(STEP, 'turbo-cache.sh'), phase], here, {
    GITHUB_OUTPUT: output,
    GITHUB_ENV: githubEnv,
    OP_CONNECT_HOST: '',
    OP_CONNECT_TOKEN: '',
    ...env,
  });
  assert.ok(ran.ok, ran.output);
  return { said: ran.output, outputs: pairs(output), env: pairs(githubEnv) };
}

describe('a newborn app repo with the two remote caches', () => {
  let origin = '';
  let sharedUrl = '';
  let sharedLog: string[] = [];
  before(async () => {
    origin = await awaitingDoctor(await born(join(here, 'web'), ['repo-turbo', 'updates'], { tenant: 'acme' }));
    // A package and an app built from it, each writing its build output and printing what it ran.
    const scripts = (name: string) => ({
      build: `mkdir -p dist && echo ${name} > dist/out.txt && echo build-ran ${name}`,
      check: `echo check-ran ${name}`,
      test: `echo test-ran ${name}`,
      e2e: `echo e2e-ran ${name}`,
    });
    put(origin, {
      'packages/lib/package.json': { name: 'lib', version: '0.0.0', private: true, scripts: scripts('lib') },
      'packages/site/package.json': {
        name: 'site',
        version: '0.0.0',
        private: true,
        scripts: scripts('site'),
        dependencies: { lib: 'workspace:*' },
      },
    });
    await relock(origin);
    await git(origin, 'add', '-A');
    await git(origin, 'commit', '--no-verify', '-q', '-m', 'born');
    const port = await freePort();
    sharedUrl = `http://127.0.0.1:${port}`;
    sharedLog = await serve(SHARED_BUCKET, port);
  });

  /** A server the step plans, starts and announces in a job, for `cache`: what the job's later steps get. */
  async function jobServer(cache: 'shared' | 'trusted'): Promise<Record<string, string>> {
    const plan = await step('plan', { CACHE: cache, OWNER: 'acme', VAULT: 'acme-ci', SERVICE_ACCOUNT: 'true' });
    const port = Number(plan.outputs.port);
    const token = plan.outputs.token ?? '';
    // What the action is given by the step: the planned port and token, the bucket, and the keys the vault holds.
    await serve(plan.outputs.bucket ?? '', port, token);
    const told = await step('announce', {
      CACHE: cache,
      KEYS: 'success',
      SERVER: 'success',
      PORT: String(port),
      TOKEN: token,
    });
    return told.env;
  }

  /** A task's miss as Turbo prints it, in a job of the forge as a group of the log. */
  const missed = (task: string) => new RegExp(`(?:${task}: |::group::${task}\\n)cache miss, executing`);

  /** A developer's machine: no job of the forge, though CI may be set there too. */
  const machine = () => ({ GITHUB_ACTIONS: '', CI: 'true', PLX_TURBO_SHARED: sharedUrl, PLX_TURBO_TRUSTED: '' });

  test('on a developer’s machine, mise test writes the shared bucket, and a second clone hits it', async () => {
    const first = await clone(origin, 'first', 'https://github.com/acme/web.git');
    const tested = await verb(first, 'test', machine());
    assert.match(tested, /turbow: the shared remote cache at http:\/\/127\.0\.0\.1:\d+, team acme-web/);
    assert.match(tested, /test-ran site/);
    const written = await keys(SHARED_BUCKET);
    assert.ok(written.length >= 4, `the shared bucket holds the run's tasks under acme-web: ${written}`);

    const second = await clone(origin, 'second', 'git@github.com:acme/web.git');
    const again = await verb(second, 'test', machine());
    assert.match(again, /cache hit, replaying logs/);
    assert.doesNotMatch(again, /cache miss/, 'every task of the second clone is a hit');

    // Outside a job there is no trusted server: build and e2e use the shared one, CI set or not.
    for (const task of ['build', 'e2e'])
      assert.match(await verb(second, task, machine()), /turbow: the shared remote cache at /, task);
  });

  test('on a developer’s machine with a Turbo login and a linked repo, a verb without a server sends nothing anywhere', async () => {
    let hits = 0;
    const listener = createServer((req, res) => {
      hits++;
      req.resume();
      res.statusCode = 404;
      res.end();
    });
    const port = await freePort();
    await new Promise<void>((resolve) => listener.listen(port, '127.0.0.1', resolve));
    try {
      const linked = await clone(origin, 'linked', 'https://github.com/acme/web');
      // What `turbo link` leaves in the checkout, and `turbo login` in Turbo's configuration directory, which
      // TURBO_CONFIG_DIR_PATH names (read by Turbo 2.11.13 as run, not documented).
      put(linked, { '.turbo/config.json': { apiUrl: `http://127.0.0.1:${port}`, teamSlug: 'linked' } });
      put(here, { 'turbo-login/turborepo/config.json': { token: 'a-login-token' } });
      const env = { ...machine(), PLX_TURBO_SHARED: 'none', TURBO_CONFIG_DIR_PATH: join(here, 'turbo-login') };
      for (const task of ['check', 'test', 'build', 'e2e']) {
        const ran = await verb(linked, task, env);
        assert.match(ran, /turbow: without a remote cache/, task);
        assert.match(ran, /Remote caching disabled/, task);
      }
      assert.equal(hits, 0, 'no request reached the linked server');
      // The control: Turbo alone sends the linked team's artifacts with the login token.
      const alone = await tryRun('mise', ['exec', '--', 'turbo', 'run', 'check', '--force'], linked, env);
      assert.ok(alone.ok, alone.output);
      assert.ok(hits > 0, 'Turbo alone reaches the linked server');
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });

  test('in a job with the step’s trusted server, build and e2e write the trusted bucket, and the shared server sees nothing', async () => {
    const job = await clone(origin, 'trusted-job', 'https://github.com/acme/web');
    const told = await jobServer('trusted');
    assert.deepEqual(Object.keys(told).sort(), ['PLX_TURBO_TRUSTED', 'PLX_TURBO_TRUSTED_TOKEN']);
    const before = requests(sharedLog).length;
    const env = { GITHUB_ACTIONS: 'true', CI: 'true', PLX_TURBO_SHARED: '', ...told };
    for (const task of ['build', 'e2e'])
      assert.match(await verb(job, task, env), /turbow: the trusted remote cache at /, task);
    assert.ok((await keys(TRUSTED_BUCKET)).length >= 3, 'the trusted bucket holds the builds and the e2e runs');
    const tested = await verb(job, 'test', env);
    assert.match(tested, /turbow: without a remote cache: this job started no shared cache server/);
    assert.equal(requests(sharedLog).length, before, 'the shared server saw no request from the job');
  });

  test('in a job with both servers, a build after a test in one checkout reads nothing the test left in the local cache', async () => {
    // A repo of its own name, so that neither bucket holds its tasks yet.
    const job = await clone(origin, 'one-checkout', 'https://github.com/acme/one-checkout');
    const env = { GITHUB_ACTIONS: 'true', CI: 'true', ...(await jobServer('shared')), ...(await jobServer('trusted')) };
    const tested = await verb(job, 'test', env);
    assert.match(tested, missed('lib:build'), 'the test built lib, into the local cache');
    const built = await verb(job, 'build', env);
    assert.doesNotMatch(built, /cache hit/, 'nothing replayed');
    assert.match(built, missed('lib:build'));
    assert.match(built, missed('site:build'));
    assert.equal((await keys(TRUSTED_BUCKET, 'acme-one-checkout')).length, 2, 'both builds reached the trusted bucket');
  });

  test('in a job where the tenant has no bucket, the step says so and every verb runs without a remote cache', async () => {
    const job = await clone(origin, 'bucketless-job', 'https://github.com/acme/web');
    const plan = await step('plan', { CACHE: 'trusted', OWNER: 'acme', VAULT: 'acme-ci', SERVICE_ACCOUNT: 'false' });
    assert.equal(plan.outputs.read, 'false');
    const told = await step('announce', { CACHE: 'trusted', KEYS: 'skipped', SERVER: 'skipped' });
    assert.deepEqual(told.env, { PLX_TURBO_TRUSTED: 'none' });
    assert.match(told.said, /without the trusted remote cache/);
    const built = await verb(job, 'build', { GITHUB_ACTIONS: 'true', CI: 'true', PLX_TURBO_SHARED: '', ...told.env });
    assert.match(built, /turbow: without a remote cache: the tenant has no trusted bucket/);
    assert.match(built, /build-ran site/);
  });

  test('in a job without the step, build fails and says why', async () => {
    const job = await clone(origin, 'stepless-job', 'https://github.com/acme/web');
    const ran = await tryRun('mise', ['run', 'build'], job, {
      GITHUB_ACTIONS: 'true',
      CI: 'true',
      PLX_TURBO_SHARED: sharedUrl,
      PLX_TURBO_TRUSTED: '',
    });
    assert.equal(ran.ok, false);
    assert.match(ran.output, /in a job of the forge, build and e2e need the trusted cache server/);
    assert.doesNotMatch(ran.output, /build-ran/);
  });
});
