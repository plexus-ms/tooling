// The two remote caches of a repo-turbo repo (Decisions § 5): the verbs reach
// Turbo through `turbow`, which the template renders beside `mise.toml`, and
// which picks the cache server for each one. Here `turbow` is run as the tasks
// run it, in a git checkout with an origin, with a stub `turbo` first on PATH
// that prints what it was handed, and with a health endpoint on a free loopback
// port standing in for a cache server; the newborn test (newborns/) runs it
// against a real server and an S3 stand-in.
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
  // The stub prints what turbow hands to Turbo: the three variables, and the arguments.
  mkdirSync(join(scratch, 'bin'));
  writeFileSync(
    join(scratch, 'bin', 'turbo'),
    '#!/bin/sh\necho "turbo api=$TURBO_API team=$TURBO_TEAM token=$TURBO_TOKEN args=$*"\n',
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
  /** What the stub turbo printed, or undefined when turbow never started it. */
  turbo?: { api: string; team: string; token: string; args: string };
  /** The lines turbow wrote itself. */
  said: string[];
}

/**
 * `./turbow <cache> run check --filter=…` in `dir`, as a task runs it, with
 * nothing of the caller's CI, Turbo or cache variables but `env`: a test run
 * in CI must see what one on a laptop sees.
 */
async function turbowIn(dir: string, cache: string, env: Record<string, string> = {}): Promise<Ran> {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name !== 'CI' && !/^(TURBO_|PLX_TURBO_)/.test(name)),
  );
  // Not spawnSync: the stand-in server answers from this process, whose loop must keep turning meanwhile.
  const ran = await new Promise<{ status: number | null; output: string }>((resolve) => {
    execFile(
      './turbow',
      [cache, 'run', 'check', '--filter={./apps/web}...'],
      { cwd: dir, env: { ...base, PATH: `${join(scratch, 'bin')}:${process.env.PATH}`, ...env } },
      (error, stdout, stderr) =>
        resolve({
          status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          output: `${stdout}${stderr}`,
        }),
    );
  });
  const lines = ran.output.split('\n').filter(Boolean);
  const printed = lines.find((line) => line.startsWith('turbo api='));
  const m = printed && /^turbo api=(.*) team=(.*) token=(.*) args=(.*)$/.exec(printed);
  return {
    status: ran.status,
    turbo: m ? { api: m[1] ?? '', team: m[2] ?? '', token: m[3] ?? '', args: m[4] ?? '' } : undefined,
    said: lines.filter((line) => line !== printed),
  };
}

const REMOTE = 'git@github.com:acme/web.git';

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

test('outside CI the shared server is the one on the fixed port, unless PLX_TURBO_SHARED names another', async () => {
  assert.match(turbow, /\$\{PLX_TURBO_SHARED:-http:\/\/127\.0\.0\.1:8585\}/);
});

test('outside CI, with the shared server answering, every verb uses it, as the repo’s owner-repo', async () => {
  const dir = checkout(REMOTE);
  for (const cache of ['shared', 'trusted']) {
    const ran = await turbowIn(dir, cache, { PLX_TURBO_SHARED: answering });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.equal(ran.turbo?.api, answering, cache);
    assert.equal(ran.turbo?.team, 'acme-web');
    assert.notEqual(ran.turbo?.token, '', 'Turbo sends no request without a token, though the server asks for none');
    assert.equal(ran.turbo?.args, 'run check --filter={./apps/web}...');
    assert.equal(ran.said.length, 1, ran.said.join('\n'));
    assert.match(ran.said[0] ?? '', new RegExp(`shared remote cache at ${answering.replaceAll('.', '\\.')}`));
  }
});

test('outside CI, with no server answering, every verb runs without a remote cache and says so in one line', async () => {
  const dir = checkout(REMOTE);
  for (const shared of [silent, 'none'])
    for (const cache of ['shared', 'trusted']) {
      // What the caller's shell may hold: without TURBO_API, Turbo would send the team and token to Vercel.
      const ran = await turbowIn(dir, cache, {
        PLX_TURBO_SHARED: shared,
        TURBO_API: 'https://example.invalid',
        TURBO_TEAM: 'someone',
        TURBO_TOKEN: 'secret',
      });
      assert.equal(ran.status, 0, ran.said.join('\n'));
      assert.deepEqual(ran.turbo, { api: '', team: '', token: '', args: 'run check --filter={./apps/web}...' });
      assert.equal(ran.said.length, 1, ran.said.join('\n'));
      assert.match(ran.said[0] ?? '', /without a remote cache/);
    }
});

test('in CI, build and e2e reach the trusted server the job started, and check and test the shared one, never the other', async () => {
  const dir = checkout('https://github.com/acme/web');
  const ci = {
    CI: 'true',
    PLX_TURBO_SHARED: silent,
    PLX_TURBO_SHARED_TOKEN: 'shared-job-token',
    PLX_TURBO_TRUSTED: answering,
    PLX_TURBO_TRUSTED_TOKEN: 'trusted-job-token',
  };
  const trusted = await turbowIn(dir, 'trusted', ci);
  assert.equal(trusted.status, 0, trusted.said.join('\n'));
  assert.deepEqual(trusted.turbo, {
    api: answering,
    team: 'acme-web',
    token: 'trusted-job-token',
    args: 'run check --filter={./apps/web}...',
  });
  const shared = await turbowIn(dir, 'shared', ci);
  assert.equal(shared.turbo?.api, silent);
  assert.equal(shared.turbo?.token, 'shared-job-token');
  // A job with the trusted server alone, as the e2e job is: check and test find no shared server there.
  const alone = await turbowIn(dir, 'shared', {
    CI: 'true',
    PLX_TURBO_TRUSTED: answering,
    PLX_TURBO_TRUSTED_TOKEN: 't',
  });
  assert.equal(alone.status, 0, alone.said.join('\n'));
  assert.deepEqual(alone.turbo, { api: '', team: '', token: '', args: 'run check --filter={./apps/web}...' });
  assert.match(alone.said.join('\n'), /without a remote cache/);
});

test('in CI without the trusted server, build and e2e fail and say why; they never fall back to the shared one', async () => {
  const dir = checkout(REMOTE);
  for (const env of [{ PLX_TURBO_SHARED: answering, PLX_TURBO_SHARED_TOKEN: 't' }, {}]) {
    const ran = await turbowIn(dir, 'trusted', { CI: 'true', ...env });
    assert.notEqual(ran.status, 0);
    assert.equal(ran.turbo, undefined, 'Turbo never ran');
    assert.match(ran.said.join('\n'), /trusted cache server/);
    assert.match(ran.said.join('\n'), /PLX_TURBO_TRUSTED/);
  }
});

test('in CI where the tenant has no bucket, every verb runs without a remote cache and says so in one line', async () => {
  const dir = checkout(REMOTE);
  for (const cache of ['shared', 'trusted']) {
    const ran = await turbowIn(dir, cache, { CI: 'true', PLX_TURBO_SHARED: 'none', PLX_TURBO_TRUSTED: 'none' });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.deepEqual(ran.turbo, { api: '', team: '', token: '', args: 'run check --filter={./apps/web}...' });
    assert.equal(ran.said.length, 1, ran.said.join('\n'));
    assert.match(ran.said[0] ?? '', /without a remote cache/);
  }
});

test('the team is owner-repo of origin, the same from SSH and HTTPS remotes and from any directory', async () => {
  for (const remote of [
    'git@github.com:acme/web.git',
    'git@github.com:Acme/Web',
    'https://github.com/acme/web',
    'https://github.com/acme/web.git',
    'https://github.com/acme/web/',
    'ssh://git@github.com/acme/web.git',
  ]) {
    const ran = await turbowIn(checkout(remote), 'shared', { PLX_TURBO_SHARED: answering });
    assert.equal(ran.turbo?.team, 'acme-web', remote);
  }
});

test('a checkout without origin has no team, and runs without a remote cache', async () => {
  const ran = await turbowIn(checkout(), 'shared', { PLX_TURBO_SHARED: answering });
  assert.equal(ran.status, 0, ran.said.join('\n'));
  assert.deepEqual(ran.turbo, { api: '', team: '', token: '', args: 'run check --filter={./apps/web}...' });
  assert.equal(ran.said.length, 1, ran.said.join('\n'));
  assert.match(ran.said[0] ?? '', /without a remote cache.*origin/);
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
