// The two remote caches of a repo-turbo repo (Decisions § 5): the verbs reach
// Turbo through `turbow`, which the template renders beside `mise.toml`, and
// which picks the cache server for each one. Here `turbow` is run as the tasks
// run it, in a git checkout with an origin, with a stub `turbo` first on PATH
// that prints every TURBO_ variable and argument it was handed, and with a
// health endpoint on a free loopback port standing in for a cache server; the
// newborn test (newborns/) runs it against a real server and an S3 stand-in.
// A job of the forge is GITHUB_ACTIONS=true; CI alone is any machine's.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { pathsOf, renderBundled, textOf } from './testing/bundled.ts';

const SHAPES = [{}, { publishes_packages: true }];
const render = (answers: Record<string, unknown> = {}) => renderBundled(['repo-turbo'], { tenant: 'acme', ...answers });

let scratch = '';
let turbow = '';
let server: Server;
let answering = '';
let silent = '';

/** A loopback port nothing listens on: taken from the system, then given back. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'plx-turbow-'));
  turbow = textOf(await render(), 'turbow');
  // The stub prints what turbow hands to Turbo, every TURBO_ variable and each argument on a line, and exits
  // with STUB_EXIT.
  mkdirSync(join(scratch, 'bin'));
  writeFileSync(
    join(scratch, 'bin', 'turbo'),
    [
      '#!/bin/sh',
      'echo turbo-ran',
      "env | grep '^TURBO_' | sed 's/^/turbo-env /'",
      'for a in "$@"; do echo "turbo-arg $a"; done',
      'exit "$STUB_EXIT"',
      '',
    ].join('\n'),
  );
  chmodSync(join(scratch, 'bin', 'turbo'), 0o755);
  server = createServer((req, res) => {
    res.statusCode = req.url === '/management/health' ? 200 : 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  answering = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  silent = `http://127.0.0.1:${await freePort()}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});

let checkouts = 0;
/** A checkout with `turbow` at its root, and `origin` at `remote` when one is given. */
function checkout(remote?: string): string {
  const dir = join(scratch, `checkout-${checkouts++}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'turbow'), turbow);
  chmodSync(join(dir, 'turbow'), 0o755);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (remote) execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
  return dir;
}

interface Ran {
  status: number | null;
  /** What the stub turbo was handed, or undefined when turbow never started it. */
  turbo?: { env: Record<string, string>; args: string[] };
  /** The lines turbow wrote itself. */
  said: string[];
}

const ARGS = ['run', 'check', '--filter={./apps/web}...'];

/**
 * `./turbow <cache> run check --filter=…` in `dir`, as a task runs it, with
 * nothing of the caller's CI, Turbo or cache variables but `env`: a test run
 * in a job of the forge must see what one on a laptop sees.
 */
async function turbowIn(dir: string, cache: string, env: Record<string, string> = {}, args = ARGS): Promise<Ran> {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => name !== 'CI' && name !== 'GITHUB_ACTIONS' && !/^(TURBO_|PLX_TURBO_)/.test(name),
    ),
  );
  // Not spawnSync: the stand-in server answers from this process, whose loop must keep turning meanwhile.
  const ran = await new Promise<{ status: number | null; output: string }>((resolve) => {
    execFile(
      './turbow',
      [cache, ...args],
      { cwd: dir, env: { ...base, STUB_EXIT: '0', PATH: `${join(scratch, 'bin')}:${process.env.PATH}`, ...env } },
      (error, stdout, stderr) =>
        resolve({
          status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          output: `${stdout}${stderr}`,
        }),
    );
  });
  const lines = ran.output.split('\n').filter(Boolean);
  const ours = (line: string) => /^turbo-(ran|env|arg)\b/.test(line);
  const turbo = lines.includes('turbo-ran')
    ? {
        env: Object.fromEntries(
          lines
            .filter((line) => line.startsWith('turbo-env '))
            .map((line) => line.slice('turbo-env '.length))
            .map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
        ),
        args: lines.filter((line) => line.startsWith('turbo-arg ')).map((line) => line.slice('turbo-arg '.length)),
      }
    : undefined;
  return { status: ran.status, turbo, said: lines.filter((line) => !ours(line)) };
}

const REMOTE = 'git@github.com:acme/web.git';
/** What Turbo gets where it runs without a remote cache: no server, no team, no token, and the local cache alone. */
const UNCACHED = { TURBO_API: '', TURBO_TEAM: '', TURBO_TOKEN: '', TURBO_CACHE: 'local:rw' };
/** What a caller's shell or a machine may hold that would send artifacts elsewhere, or otherwise, than turbow says. */
const STRAY = {
  TURBO_API: 'https://example.invalid',
  TURBO_TEAM: 'someone',
  TURBO_TEAMID: 'team_someone',
  TURBO_TOKEN: 'secret',
  TURBO_CACHE: 'remote:r',
  TURBO_REMOTE_CACHE_SIGNATURE_KEY: 'a-key',
  TURBO_REMOTE_CACHE_READ_ONLY: 'true',
  TURBO_PREFLIGHT: 'true',
  TURBO_REMOTE_ONLY: 'true',
};
/** A job of the forge, which sets both. */
const JOB = { GITHUB_ACTIONS: 'true', CI: 'true' };

test('turbow is rendered in every repo, executable, beside mise.toml', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    assert.equal(result.tree.get('turbow')?.mode, 0o100755, JSON.stringify(answers));
    assert.match(textOf(result, 'turbow'), /^#!\/bin\/sh\n/);
  }
});

/** What a task runs: its body from `run =` on. */
const runOf = (mise: string, name: string): string => {
  const body = new RegExp(`^\\[tasks\\.${name}\\]\\n([\\s\\S]*?)(?=^\\[[a-z]|(?![\\s\\S]))`, 'm').exec(mise)?.[1] ?? '';
  return body.slice(body.indexOf('run ='));
};

test('check and test reach Turbo through the shared cache, build and e2e through the trusted one, dev through none', async () => {
  for (const answers of SHAPES) {
    const mise = textOf(await render(answers), 'mise.toml');
    for (const [verb, cache] of [
      ['check', 'shared'],
      ['test', 'shared'],
      ['build', 'trusted'],
      ['e2e', 'trusted'],
    ] as const) {
      const run = runOf(mise, verb);
      assert.match(run, new RegExp(`^\\./turbow ${cache} run ${verb}\\b`, 'm'), `${verb} ${JSON.stringify(answers)}`);
      assert.doesNotMatch(run, /^turbo /m, `${verb} calls no turbo but through turbow`);
    }
    assert.doesNotMatch(runOf(mise, 'dev'), /turbow/, 'dev, whose task is never cached, asks for no cache');
  }
});

test('outside a job the shared server is the one on the fixed port, unless PLX_TURBO_SHARED names another', async () => {
  assert.match(turbow, /\$\{PLX_TURBO_SHARED:-http:\/\/127\.0\.0\.1:8585\}/);
});

test('outside a job, CI set or not, with the shared server answering, every verb uses it, as the repo’s owner-repo, and nothing else reaches Turbo', async () => {
  const dir = checkout(REMOTE);
  for (const ci of [{}, { CI: 'true' }])
    for (const cache of ['shared', 'trusted']) {
      const ran = await turbowIn(dir, cache, { ...STRAY, ...ci, PLX_TURBO_SHARED: answering });
      assert.equal(ran.status, 0, ran.said.join('\n'));
      assert.deepEqual(ran.turbo?.env, {
        TURBO_API: answering,
        TURBO_TEAM: 'acme-web',
        TURBO_TOKEN: 'local',
        TURBO_CACHE: 'local:rw,remote:rw',
      });
      assert.deepEqual(ran.turbo?.args, ARGS);
      assert.equal(ran.said.length, 1, ran.said.join('\n'));
      assert.match(ran.said[0] ?? '', new RegExp(`shared remote cache at ${answering.replaceAll('.', '\\.')}`));
    }
});

test('outside a job, with no server answering, every verb runs without a remote cache, tells Turbo so, and says so in one line', async () => {
  const dir = checkout(REMOTE);
  for (const shared of [silent, 'none'])
    for (const cache of ['shared', 'trusted']) {
      const ran = await turbowIn(dir, cache, { ...STRAY, PLX_TURBO_SHARED: shared });
      assert.equal(ran.status, 0, ran.said.join('\n'));
      assert.deepEqual(ran.turbo?.env, UNCACHED);
      assert.equal(ran.said.length, 1, ran.said.join('\n'));
      assert.match(ran.said[0] ?? '', /without a remote cache/);
    }
});

test('in a job, build and e2e reach the trusted server the job started, with the remote cache alone, and check and test the shared one', async () => {
  const dir = checkout('https://github.com/acme/web');
  const job = {
    ...STRAY,
    ...JOB,
    PLX_TURBO_SHARED: silent,
    PLX_TURBO_SHARED_TOKEN: 'shared-job-token',
    PLX_TURBO_TRUSTED: answering,
    PLX_TURBO_TRUSTED_TOKEN: 'trusted-job-token',
  };
  const trusted = await turbowIn(dir, 'trusted', job);
  assert.equal(trusted.status, 0, trusted.said.join('\n'));
  // The local cache may hold what a shared run restored in this checkout; a trusted run never reads it.
  assert.deepEqual(trusted.turbo?.env, {
    TURBO_API: answering,
    TURBO_TEAM: 'acme-web',
    TURBO_TOKEN: 'trusted-job-token',
    TURBO_CACHE: 'remote:rw',
  });
  const shared = await turbowIn(dir, 'shared', job);
  assert.deepEqual(shared.turbo?.env, {
    TURBO_API: silent,
    TURBO_TEAM: 'acme-web',
    TURBO_TOKEN: 'shared-job-token',
    TURBO_CACHE: 'local:rw,remote:rw',
  });
  // A job with the trusted server alone, as the e2e job is: check and test find no shared server there.
  const alone = await turbowIn(dir, 'shared', { ...JOB, PLX_TURBO_TRUSTED: answering, PLX_TURBO_TRUSTED_TOKEN: 't' });
  assert.equal(alone.status, 0, alone.said.join('\n'));
  assert.deepEqual(alone.turbo?.env, UNCACHED);
  assert.match(alone.said.join('\n'), /without a remote cache/);
});

test('TURBO_FORCE stays what it was, a run that reads no cache and writes the caches it has', async () => {
  const dir = checkout(REMOTE);
  const force = { TURBO_FORCE: 'true' };
  assert.equal(
    (await turbowIn(dir, 'shared', { ...force, PLX_TURBO_SHARED: answering })).turbo?.env.TURBO_CACHE,
    'local:w,remote:w',
  );
  assert.equal(
    (await turbowIn(dir, 'shared', { ...force, PLX_TURBO_SHARED: 'none' })).turbo?.env.TURBO_CACHE,
    'local:w',
  );
  const trusted = await turbowIn(dir, 'trusted', { ...force, ...JOB, PLX_TURBO_TRUSTED: answering });
  assert.equal(trusted.turbo?.env.TURBO_CACHE, 'remote:w');
  assert.equal(trusted.turbo?.env.TURBO_FORCE, undefined, 'the cache setting says it all');
});

test('in a job without the trusted server, build and e2e fail and say why; they never fall back to the shared one', async () => {
  const dir = checkout(REMOTE);
  for (const env of [{ PLX_TURBO_SHARED: answering, PLX_TURBO_SHARED_TOKEN: 't' }, {}]) {
    const ran = await turbowIn(dir, 'trusted', { ...JOB, ...env });
    assert.notEqual(ran.status, 0);
    assert.equal(ran.turbo, undefined, 'Turbo never ran');
    assert.match(ran.said.join('\n'), /trusted cache server/);
    assert.match(ran.said.join('\n'), /PLX_TURBO_TRUSTED/);
  }
});

test('CI alone is no job: build and e2e on a machine with CI=true use the shared server, and fail for want of none', async () => {
  const dir = checkout(REMOTE);
  for (const ci of ['true', '1', 'yes']) {
    const ran = await turbowIn(dir, 'trusted', { CI: ci, PLX_TURBO_SHARED: answering });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.equal(ran.turbo?.env.TURBO_API, answering, ci);
  }
});

test('in a job where the tenant has no bucket, every verb runs without a remote cache and says so in one line', async () => {
  const dir = checkout(REMOTE);
  for (const cache of ['shared', 'trusted']) {
    const ran = await turbowIn(dir, cache, { ...JOB, PLX_TURBO_SHARED: 'none', PLX_TURBO_TRUSTED: 'none' });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.deepEqual(ran.turbo?.env, UNCACHED);
    assert.equal(ran.said.length, 1, ran.said.join('\n'));
    assert.match(ran.said[0] ?? '', /without a remote cache/);
  }
});

test('turbow exits with Turbo’s status and hands it every argument as it was given', async () => {
  const dir = checkout(REMOTE);
  const failed = await turbowIn(dir, 'shared', { PLX_TURBO_SHARED: answering, STUB_EXIT: '3' });
  assert.equal(failed.status, 3);
  const args = ['run', 'check', '--filter=a b', '', '--summarize=two  spaces'];
  assert.deepEqual((await turbowIn(dir, 'shared', { PLX_TURBO_SHARED: 'none' }, args)).turbo?.args, args);
});

test('the team is owner-repo of origin, the same from SSH and HTTPS remotes and from any directory', async () => {
  for (const remote of [
    'git@github.com:acme/web.git',
    'git@github.com:Acme/Web',
    'https://github.com/acme/web',
    'https://github.com/acme/web.git',
    'https://github.com/acme/web/',
    'ssh://git@github.com/acme/web.git',
    'HTTPS://GITHUB.COM/ACME/WEB.GIT',
    'ssh://git@github.com:2222/acme/web',
    'https://user:token@github.com/acme/web.git',
  ]) {
    const ran = await turbowIn(checkout(remote), 'shared', { PLX_TURBO_SHARED: answering });
    assert.equal(ran.turbo?.env.TURBO_TEAM, 'acme-web', remote);
  }
});

test('the team holds only [a-z0-9._-], every other character a dash, and a nested group keeps its last two names', async () => {
  for (const [remote, team] of [
    ['https://git.example.com/Group/Sub%20Group/re po.git', 'sub-20group-re-po'],
    ['https://git.example.com/o/r#x?y.git', 'o-r-x-y'],
    ['https://git.example.com/ä/ü.git', 'o-r'],
    ['https://git.example.com/group/sub/repo.git', 'sub-repo'],
    ['git@git.example.com:acme/web.v2_x.git', 'acme-web.v2_x'],
  ] as const) {
    const ran = await turbowIn(checkout(remote), 'shared', { PLX_TURBO_SHARED: answering });
    if (team === 'o-r') assert.match(ran.turbo?.env.TURBO_TEAM ?? '', /^-+--+$/, remote);
    else assert.equal(ran.turbo?.env.TURBO_TEAM, team, remote);
  }
});

test('a checkout without origin, or whose origin names no owner, has no team, and runs without a remote cache', async () => {
  for (const [remote, why] of [
    [undefined, /origin/],
    ['git@git.example.com:repo.git', /owner/],
    ['https://git.example.com/repo.git', /owner/],
  ] as const) {
    const ran = await turbowIn(checkout(remote), 'shared', { PLX_TURBO_SHARED: answering });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.deepEqual(ran.turbo?.env, UNCACHED, String(remote));
    assert.equal(ran.said.length, 1, ran.said.join('\n'));
    assert.match(ran.said[0] ?? '', /without a remote cache/);
    assert.match(ran.said[0] ?? '', why);
  }
});

// Where a job gets its cache server: the step turbo-cache of this repo, which _check.yml starts for every repo.

/** The job `name` of a rendered workflow, as text, up to the next job. */
const jobOf = (workflow: string, name: string): string =>
  new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n|(?![\\s\\S]))`, 'm').exec(workflow)?.[1] ?? '';

test('no workflow of a repo asks for the cache, and the answer ci_registry changes nothing of the check job', async () => {
  for (const ci_strategy of ['github', 'on-prem', 'hybrid'])
    for (const answers of SHAPES) {
      const results = await Promise.all(
        ['ghcr', 'own'].map((ci_registry) => render({ ...answers, ci_strategy, ci_registry })),
      );
      for (const result of results)
        for (const path of pathsOf(result).filter((p) => p.startsWith('.github/workflows/')))
          assert.doesNotMatch(textOf(result, path), /turbo-cache/, path);
      const [ghcr, own] = results;
      if (!ghcr || !own) throw new Error('two renders');
      for (const path of pathsOf(ghcr).filter((p) => p.startsWith('.github/workflows/on_')))
        assert.equal(jobOf(textOf(ghcr, path), 'check'), jobOf(textOf(own, path), 'check'), `${path} ${ci_strategy}`);
    }
});

test('a package repo’s check job hands the vault’s token to _check.yml, as an app repo’s does', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    for (const path of ['.github/workflows/on_pr.yml', '.github/workflows/on_push.yml']) {
      const check = jobOf(textOf(result, path), 'check');
      assert.match(check, /_check\.yml@/, path);
      assert.match(check, /op-service-account-token: \$\{\{ secrets\.OP_SERVICE_ACCOUNT_TOKEN \}\}/, path);
    }
  }
});

test('_check.yml starts the shared cache server for every repo, by the step at the commit of the workflow', () => {
  const workflow = parse(
    readFileSync(join(import.meta.dirname, '..', '..', '..', '.github', 'workflows', '_check.yml'), 'utf8'),
  );
  assert.ok(!('turbo-cache' in workflow.on.workflow_call.inputs), 'no input switches the cache');
  const steps: { uses?: string; if?: string; with?: Record<string, string> }[] = workflow.jobs.check.steps;
  const cache = steps.filter((step) => step.uses?.includes('turbo-cache'));
  assert.equal(cache.length, 1);
  assert.equal(cache[0]?.uses, '$/.github/actions/turbo-cache');
  assert.equal(cache[0]?.with?.cache, 'shared');
  assert.equal(cache[0]?.if, undefined, 'started for every repo');
});
