// The two remote caches of a repo-turbo repo (Decisions § 5): the verbs reach
// Turbo through `turbow`, which the template renders beside `mise.toml`, and
// which picks the cache server for each one. Here `turbow` is run as the tasks
// run it, in a git checkout with an origin, with a stub `turbo` first on PATH
// that prints every TURBO_ variable and argument it was handed, and with a
// stand-in for a cache server's token check on loopback: on a free port, and
// on the fixed ports 8585 and 8586 of an address of 127.0.0.0/8 that stands in
// for the cache host the repo's mise.toml names (PLX_TURBO_CACHE_HOST, which
// mise sets from it). The newborn test (newborns/) runs `turbow` against the
// real servers, as the role plexus.ci.turbo_cache runs them. A job of the forge
// is GITHUB_ACTIONS=true; CI alone is any machine's.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { pathsOf, renderBundled, runOf, textOf } from './testing/bundled.ts';

const SHAPES = [{}, { publishes_packages: true }];
const render = (answers: Record<string, unknown> = {}) => renderBundled(['repo-turbo'], { tenant: 'acme', ...answers });

/** The tokens the stand-in takes; any other, or none, it refuses with 401, as the server does. */
const SHARED_TOKEN = 'shared-token';
const TRUSTED_TOKEN = 'trusted-token';

let scratch = '';
let turbow = '';
const servers: Server[] = [];
/** A stand-in on a free loopback port. */
let answering = '';
/** A loopback port nothing listens on. */
let silent = '';
/** A server on loopback that takes every request and never answers, and one that answers every request with 500. */
let hanging = '';
let failing = '';
/** The stand-in cache host: an address of 127.0.0.0/8 with a stand-in on 8585 and on 8586. */
let host = '';
/** A PATH of the stub turbo and of what turbow and the stub run besides, without node. */
let noNode = '';

/** A stand-in that answers Turbo's status request: 200 with a token it takes, 401 otherwise. */
async function standIn(address: string, port: number): Promise<number> {
  const server = createServer((req, res) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    res.statusCode =
      req.url !== '/v8/artifacts/status' ? 404 : [SHARED_TOKEN, TRUSTED_TOKEN].includes(token) ? 200 : 401;
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, resolve);
  });
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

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
  // The stub writes what turbow hands to Turbo into the file STUB_TRACE, every TURBO_ variable and each argument
  // on a line, and exits with STUB_EXIT. Asked for a dry run (--dry=json), it prints STUB_DRY, Turbo's JSON of the
  // run's tasks, and exits with STUB_DRY_EXIT.
  mkdirSync(join(scratch, 'bin'));
  writeFileSync(
    join(scratch, 'bin', 'turbo'),
    [
      '#!/bin/sh',
      '{',
      '  echo turbo-ran',
      "  env | grep '^TURBO_' | sed 's/^/turbo-env /'",
      '  for a in "$@"; do echo "turbo-arg $a"; done',
      '} >> "$STUB_TRACE"',
      'for a in "$@"; do',
      '  if [ "$a" = --dry=json ]; then printf \'%s\\n\' "$STUB_DRY"; exit "$STUB_DRY_EXIT"; fi',
      'done',
      'exit "$STUB_EXIT"',
      '',
    ].join('\n'),
  );
  chmodSync(join(scratch, 'bin', 'turbo'), 0o755);
  mkdirSync(join(scratch, 'no-node'));
  for (const tool of ['git', 'tr', 'sed', 'env', 'grep']) {
    const found = (process.env.PATH ?? '')
      .split(':')
      .map((dir) => join(dir, tool))
      .find((path) => {
        try {
          accessSync(path, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      });
    if (!found) throw new Error(`no ${tool} on PATH`);
    symlinkSync(found, join(scratch, 'no-node', tool));
  }
  noNode = `${join(scratch, 'bin')}:${join(scratch, 'no-node')}`;
  answering = `http://127.0.0.1:${await standIn('127.0.0.1', 0)}`;
  silent = `http://127.0.0.1:${await freePort()}`;
  for (const [answer, set] of [
    [() => {}, (url: string) => (hanging = url)],
    [
      (_: unknown, res: { statusCode: number; end(): void }) => {
        res.statusCode = 500;
        res.end();
      },
      (url: string) => (failing = url),
    ],
  ] as const) {
    const server = createServer(answer);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    set(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
  // An address of its own, so that a server the machine runs on 127.0.0.1:8585 is never in the way.
  for (let tries = 0; !host; tries++) {
    const address = `127.85.86.${2 + Math.floor(Math.random() * 250)}`;
    try {
      await standIn(address, 8585);
      await standIn(address, 8586);
      host = address;
    } catch (error) {
      if (tries > 20) throw error;
    }
  }
});

after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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

interface Handed {
  env: Record<string, string>;
  args: string[];
}

interface Ran {
  status: number | null;
  /** What the stub turbo was handed in each run, in their order. */
  runs: Handed[];
  /** What it was handed in the last run, or undefined when turbow never started it. */
  turbo?: Handed;
  /** The lines turbow wrote itself. */
  said: string[];
}

const ARGS = ['run', 'check', '--filter={./apps/web}...'];

/**
 * `./turbow <cache> run check --filter=…` in `dir`, as a task runs it, with
 * nothing of the caller's CI, Turbo or cache variables but `env`: a test run
 * in a job of the forge must see what one on a laptop sees.
 */
let traces = 0;
async function turbowIn(dir: string, cache: string, env: Record<string, string> = {}, args = ARGS): Promise<Ran> {
  const trace = join(scratch, `trace-${traces++}`);
  writeFileSync(trace, '');
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => name !== 'CI' && name !== 'GITHUB_ACTIONS' && !/^(TURBO_|PLX_TURBO_)/.test(name),
    ),
  );
  // Not spawnSync: the stand-ins answer from this process, whose loop must keep turning meanwhile.
  const ran = await new Promise<{ status: number | null; output: string }>((resolve) => {
    execFile(
      './turbow',
      [cache, ...args],
      {
        cwd: dir,
        env: {
          ...base,
          STUB_EXIT: '0',
          STUB_DRY: '{"tasks":[]}',
          STUB_DRY_EXIT: '0',
          STUB_TRACE: trace,
          PATH: `${join(scratch, 'bin')}:${process.env.PATH}`,
          ...env,
        },
      },
      (error, stdout, stderr) =>
        resolve({
          status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          output: `${stdout}${stderr}`,
        }),
    );
  });
  const runs: Handed[] = [];
  for (const line of readFileSync(trace, 'utf8').split('\n').filter(Boolean)) {
    if (line === 'turbo-ran') runs.push({ env: {}, args: [] });
    const run = runs.at(-1) as Handed;
    if (line.startsWith('turbo-env ')) {
      const pair = line.slice('turbo-env '.length);
      run.env[pair.slice(0, pair.indexOf('='))] = pair.slice(pair.indexOf('=') + 1);
    } else if (line.startsWith('turbo-arg ')) run.args.push(line.slice('turbo-arg '.length));
  }
  return { status: ran.status, runs, turbo: runs.at(-1), said: ran.output.split('\n').filter(Boolean) };
}

const REMOTE = 'git@github.com:acme/web.git';
/**
 * What Turbo gets where it runs without a remote cache: no server, no team, no token, and the local cache alone; in a
 * job, a trusted verb never the local cache, which a shared run of the checkout may have filled.
 */
const uncached = (setting = 'local:rw') => ({
  TURBO_API: '',
  TURBO_TEAM: '',
  TURBO_TEAMID: '',
  TURBO_TOKEN: '',
  TURBO_CACHE: setting,
});
/** What a caller's shell or a machine may hold that would send artifacts elsewhere, or otherwise, than turbow says. */
const STRAY = {
  TURBO_API: 'https://example.invalid',
  TURBO_TEAM: 'someone',
  TURBO_TEAMID: 'team_someone',
  TURBO_TOKEN: 'secret',
  TURBO_LOGIN: 'https://example.invalid/login',
  TURBO_CACHE: 'remote:r',
  TURBO_REMOTE_CACHE_SIGNATURE_KEY: 'a-key',
  TURBO_REMOTE_CACHE_TIMEOUT: '1',
  TURBO_REMOTE_CACHE_UPLOAD_TIMEOUT: '1',
  TURBO_REMOTE_CACHE_READ_ONLY: 'true',
  TURBO_PREFLIGHT: 'true',
  TURBO_REMOTE_ONLY: 'true',
};
/** A job of the forge, which sets both. */
const JOB = { GITHUB_ACTIONS: 'true', CI: 'true' };
/** Both tokens, as a `repo` slot or a job on the forge's runners holds them. */
const TOKENS = { PLX_TURBO_SHARED_TOKEN: SHARED_TOKEN, PLX_TURBO_TRUSTED_TOKEN: TRUSTED_TOKEN };
/** The cache host as mise sets it from the repo's mise.toml, and its two servers. */
const HOST = () => ({ PLX_TURBO_CACHE_HOST: host });
const hostShared = () => `http://${host}:8585`;
const hostTrusted = () => `http://${host}:8586`;
/** turbow's line where it uses a server: `the <cache> remote cache at <url>, team <team>`. */
const using = (cache: string, url: string) =>
  new RegExp(`^turbow: the ${cache} remote cache at ${url.replaceAll('.', '\\.')}, team acme-web$`);

test('turbow is rendered in every repo, executable, beside mise.toml', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    assert.equal(result.tree.get('turbow')?.mode, 0o100755, JSON.stringify(answers));
    assert.match(textOf(result, 'turbow'), /^#!\/bin\/sh\n/);
  }
});

test('check and test reach Turbo through the shared cache, with the builds they read in a package repo, build, e2e and an app repo’s publish through the trusted one, dev through none', async () => {
  for (const answers of SHAPES) {
    const mise = textOf(await render(answers), 'mise.toml');
    const shared = answers.publishes_packages ? 'shared\\+builds' : 'shared';
    for (const [verb, cache] of [
      ['check', shared],
      ['test', shared],
      ['build', 'trusted'],
      ['e2e', 'trusted'],
      // A package repo publishes with changesets, by no Turbo task.
      ...(answers.publishes_packages ? [] : [['publish', 'trusted'] as const]),
    ] as const) {
      const run = runOf(mise, verb);
      assert.match(run, new RegExp(`^\\./turbow ${cache} run ${verb}\\b`, 'm'), `${verb} ${JSON.stringify(answers)}`);
      assert.doesNotMatch(run, /^turbo /m, `${verb} calls no turbo but through turbow`);
    }
    assert.doesNotMatch(runOf(mise, 'dev'), /turbow/, 'dev, whose task is never cached, asks for no cache');
  }
});

test('outside a job, CI set or not, every verb uses the shared server of the cache host, with the shared token, as the repo’s owner-repo, and nothing else reaches Turbo', async () => {
  const dir = checkout(REMOTE);
  for (const ci of [{}, { CI: 'true' }])
    for (const cache of ['shared', 'trusted']) {
      const ran = await turbowIn(dir, cache, { ...STRAY, ...ci, ...HOST(), ...TOKENS });
      assert.equal(ran.status, 0, ran.said.join('\n'));
      assert.deepEqual(ran.turbo?.env, {
        TURBO_API: hostShared(),
        TURBO_TEAM: 'acme-web',
        TURBO_TEAMID: '',
        TURBO_TOKEN: SHARED_TOKEN,
        TURBO_CACHE: 'local:rw,remote:rw',
      });
      assert.deepEqual(ran.turbo?.args, ARGS);
      assert.equal(ran.said.length, 1, ran.said.join('\n'));
      assert.match(ran.said[0] ?? '', using('shared', hostShared()));
    }
});

test('in a job, build, e2e and publish use the trusted server of the cache host and no local cache, check and test the shared one', async () => {
  const dir = checkout('https://github.com/acme/web');
  const trusted = await turbowIn(dir, 'trusted', { ...STRAY, ...JOB, ...HOST(), ...TOKENS });
  assert.equal(trusted.status, 0, trusted.said.join('\n'));
  assert.deepEqual(trusted.turbo?.env, {
    TURBO_API: hostTrusted(),
    TURBO_TEAM: 'acme-web',
    TURBO_TEAMID: '',
    TURBO_TOKEN: TRUSTED_TOKEN,
    TURBO_CACHE: 'remote:rw',
  });
  assert.match(trusted.said.join('\n'), using('trusted', hostTrusted()));
  const shared = await turbowIn(dir, 'shared', { ...STRAY, ...JOB, ...HOST(), ...TOKENS });
  assert.deepEqual(shared.turbo?.env, {
    TURBO_API: hostShared(),
    TURBO_TEAM: 'acme-web',
    TURBO_TEAMID: '',
    TURBO_TOKEN: SHARED_TOKEN,
    TURBO_CACHE: 'local:rw,remote:rw',
  });
});

test('a server the environment names, as a slot’s names its own host’s, comes before the cache host, in a job and outside one', async () => {
  const dir = checkout(REMOTE);
  const slot = { ...HOST(), ...TOKENS, PLX_TURBO_SHARED: answering, PLX_TURBO_TRUSTED: answering };
  for (const [where, cache, url] of [
    [{}, 'shared', answering],
    [{}, 'trusted', answering],
    [JOB, 'shared', answering],
    [JOB, 'trusted', answering],
  ] as const) {
    const ran = await turbowIn(dir, cache, { ...where, ...slot });
    assert.equal(ran.turbo?.env.TURBO_API, url, `${cache} ${JSON.stringify(where)}`);
  }
  // Each address on its own: the other verb still goes to the cache host.
  const sharedOnly = { ...HOST(), ...TOKENS, PLX_TURBO_SHARED: answering };
  assert.equal((await turbowIn(dir, 'shared', { ...JOB, ...sharedOnly })).turbo?.env.TURBO_API, answering);
  assert.equal((await turbowIn(dir, 'trusted', { ...JOB, ...sharedOnly })).turbo?.env.TURBO_API, hostTrusted());
  const trustedOnly = { ...HOST(), ...TOKENS, PLX_TURBO_TRUSTED: answering };
  assert.equal((await turbowIn(dir, 'trusted', { ...JOB, ...trustedOnly })).turbo?.env.TURBO_API, answering);
  assert.equal((await turbowIn(dir, 'shared', { ...JOB, ...trustedOnly })).turbo?.env.TURBO_API, hostShared());
  // Empty is no address: the cache host's.
  const empty = { ...HOST(), ...TOKENS, PLX_TURBO_SHARED: '', PLX_TURBO_TRUSTED: '' };
  assert.equal((await turbowIn(dir, 'shared', empty)).turbo?.env.TURBO_API, hostShared());
  assert.equal((await turbowIn(dir, 'trusted', { ...JOB, ...empty })).turbo?.env.TURBO_API, hostTrusted());
});

test('where neither the repo nor the environment names a server, every verb runs without a remote cache and says so in one line, in a job too', async () => {
  const dir = checkout(REMOTE);
  for (const [where, cache, setting] of [
    [{}, 'shared', 'local:rw'],
    [{}, 'trusted', 'local:rw'],
    [JOB, 'shared', 'local:rw'],
    [JOB, 'trusted', 'remote:rw'],
  ] as const)
    for (const named of [{}, { PLX_TURBO_CACHE_HOST: '', PLX_TURBO_SHARED: '', PLX_TURBO_TRUSTED: '' }]) {
      const ran = await turbowIn(dir, cache, { ...STRAY, ...where, ...TOKENS, ...named });
      const label = `${cache} ${JSON.stringify(where)} ${JSON.stringify(named)}`;
      assert.equal(ran.status, 0, label);
      assert.deepEqual(ran.turbo?.env, uncached(setting), label);
      assert.equal(ran.said.length, 1, ran.said.join('\n'));
      assert.match(ran.said[0] ?? '', /^turbow: without a remote cache: .*turbo_cache_host/, label);
    }
});

test('where the server does not answer, or refuses the token, the verb runs without a remote cache and says so in one line, in a job too', async () => {
  const dir = checkout(REMOTE);
  for (const [server, token, why] of [
    [silent, SHARED_TOKEN, `nothing answers at ${silent}`],
    [answering, 'another-token', `the shared remote cache at ${answering} refuses the token`],
  ] as const)
    for (const where of [{}, JOB]) {
      const ran = await turbowIn(dir, 'shared', {
        ...STRAY,
        ...where,
        PLX_TURBO_SHARED: server,
        PLX_TURBO_SHARED_TOKEN: token,
      });
      assert.equal(ran.status, 0, ran.said.join('\n'));
      assert.deepEqual(ran.turbo?.env, uncached());
      assert.deepEqual(ran.said, [`turbow: without a remote cache: ${why}`]);
    }
  const trusted = await turbowIn(dir, 'trusted', { ...JOB, PLX_TURBO_TRUSTED: silent, ...TOKENS });
  assert.equal(trusted.status, 0, trusted.said.join('\n'));
  assert.deepEqual(trusted.turbo?.env, uncached('remote:rw'));
  assert.deepEqual(trusted.said, [`turbow: without a remote cache: nothing answers at ${silent}`]);
});

test('where no node is on PATH to ask the server with, the verb runs without a remote cache and says so in one line, in a job too', async () => {
  const dir = checkout(REMOTE);
  for (const [cache, where, url, setting] of [
    ['shared', {}, hostShared(), 'local:rw'],
    ['trusted', JOB, hostTrusted(), 'remote:rw'],
  ] as const) {
    const ran = await turbowIn(dir, cache, { ...where, ...HOST(), ...TOKENS, PATH: noNode });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.deepEqual(ran.turbo?.env, uncached(setting));
    assert.equal(ran.said.length, 1, ran.said.join('\n'));
    assert.match(
      ran.said[0] ?? '',
      new RegExp(`^turbow: without a remote cache: no node .*${url.replaceAll('.', '\\.')}`),
    );
  }
});

test('a server that takes the request and does not answer within two seconds is given up, and one that answers 500 is none to use', {
  timeout: 15_000,
}, async () => {
  const dir = checkout(REMOTE);
  for (const server of [hanging, failing]) {
    const started = Date.now();
    const ran = await turbowIn(dir, 'shared', { PLX_TURBO_SHARED: server, PLX_TURBO_SHARED_TOKEN: SHARED_TOKEN });
    assert.ok(Date.now() - started < 5000, `${server} given up after ${Date.now() - started} ms`);
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.deepEqual(ran.turbo?.env, uncached());
    assert.deepEqual(ran.said, [`turbow: without a remote cache: nothing answers at ${server}`]);
  }
});

test('outside a job, a shared server without a token is no remote cache, and the line names the variable', async () => {
  const dir = checkout(REMOTE);
  for (const cache of ['shared', 'trusted']) {
    const ran = await turbowIn(dir, cache, { ...HOST(), PLX_TURBO_TRUSTED_TOKEN: TRUSTED_TOKEN });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.deepEqual(ran.turbo?.env, uncached());
    assert.equal(ran.said.length, 1, ran.said.join('\n'));
    assert.match(ran.said[0] ?? '', /^turbow: without a remote cache: .*PLX_TURBO_SHARED_TOKEN/);
  }
});

test('in a job, a trusted server without the trusted token fails build, e2e and publish in one line, and never falls back to the shared one', async () => {
  const dir = checkout(REMOTE);
  for (const named of [HOST(), { PLX_TURBO_TRUSTED: answering }])
    for (const token of [{}, { PLX_TURBO_TRUSTED_TOKEN: '' }]) {
      const ran = await turbowIn(dir, 'trusted', {
        ...JOB,
        ...named,
        ...token,
        PLX_TURBO_SHARED: answering,
        PLX_TURBO_SHARED_TOKEN: SHARED_TOKEN,
      });
      assert.notEqual(ran.status, 0);
      assert.equal(ran.turbo, undefined, 'Turbo never ran');
      assert.equal(ran.said.length, 1, ran.said.join('\n'));
      assert.match(ran.said[0] ?? '', /^turbow: .*trusted.*PLX_TURBO_TRUSTED_TOKEN/);
    }
});

test('in a job where plx-ci setup found no trusted server that answers, build, e2e and publish use the job’s local cache, need no token, and say so in one line', async () => {
  const dir = checkout(REMOTE);
  // setup hands the job PLX_TURBO_TRUSTED=local, over a slot's own address and the cache host alike.
  for (const named of [{}, HOST(), { ...HOST(), PLX_TURBO_TRUSTED: answering }])
    for (const tokens of [{}, TOKENS]) {
      const ran = await turbowIn(dir, 'trusted', { ...STRAY, ...JOB, ...named, ...tokens, PLX_TURBO_TRUSTED: 'local' });
      const label = `${JSON.stringify(named)} ${JSON.stringify(tokens)}`;
      assert.equal(ran.status, 0, `${label}\n${ran.said.join('\n')}`);
      assert.deepEqual(ran.turbo?.env, uncached('local:rw'), label);
      assert.deepEqual(ran.turbo?.args, ARGS);
      assert.equal(ran.said.length, 1, ran.said.join('\n'));
      assert.match(ran.said[0] ?? '', /^turbow: without a remote cache: plx-ci setup .*the job's local cache/, label);
    }
});

test('PLX_TURBO_TRUSTED=local changes nothing for check and test in a job, nor for any verb outside one', async () => {
  const dir = checkout(REMOTE);
  for (const [where, cache] of [
    [JOB, 'shared'],
    [{}, 'shared'],
    [{}, 'trusted'],
  ] as const) {
    const ran = await turbowIn(dir, cache, { ...where, ...HOST(), ...TOKENS, PLX_TURBO_TRUSTED: 'local' });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.deepEqual(ran.turbo?.env, {
      TURBO_API: hostShared(),
      TURBO_TEAM: 'acme-web',
      TURBO_TEAMID: '',
      TURBO_TOKEN: SHARED_TOKEN,
      TURBO_CACHE: 'local:rw,remote:rw',
    });
  }
});

test('CI alone is no job: build and e2e on a machine with CI=true use the shared server, and need no trusted token', async () => {
  const dir = checkout(REMOTE);
  for (const ci of ['true', '1', 'yes']) {
    const ran = await turbowIn(dir, 'trusted', { CI: ci, ...HOST(), PLX_TURBO_SHARED_TOKEN: SHARED_TOKEN });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.equal(ran.turbo?.env.TURBO_API, hostShared(), ci);
  }
});

test('GITHUB_ACTIONS other than true is no job: build and e2e use the shared server', async () => {
  const dir = checkout(REMOTE);
  for (const value of ['false', '1', 'yes']) {
    const ran = await turbowIn(dir, 'trusted', {
      GITHUB_ACTIONS: value,
      ...HOST(),
      PLX_TURBO_SHARED_TOKEN: SHARED_TOKEN,
    });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.equal(ran.turbo?.env.TURBO_API, hostShared(), value);
  }
});

test('TURBO_FORCE reaches Turbo as it was given, which forces whatever TURBO_CACHE says, in every case', async () => {
  const dir = checkout(REMOTE);
  for (const force of ['true', '1'])
    for (const [cache, env, setting] of [
      ['shared', {}, 'local:rw'],
      ['shared', { ...HOST(), ...TOKENS }, 'local:rw,remote:rw'],
      ['trusted', { ...JOB, ...HOST(), ...TOKENS }, 'remote:rw'],
    ] as const) {
      const ran = await turbowIn(dir, cache, { ...env, TURBO_FORCE: force });
      assert.equal(ran.turbo?.env.TURBO_FORCE, force, `${force} ${cache} ${setting}`);
      assert.equal(ran.turbo?.env.TURBO_CACHE, setting, `${force} ${cache}`);
    }
});

test('turbow exits with Turbo’s status and hands it every argument as it was given', async () => {
  const dir = checkout(REMOTE);
  const failed = await turbowIn(dir, 'shared', { ...HOST(), ...TOKENS, STUB_EXIT: '3' });
  assert.equal(failed.status, 3);
  const args = ['run', 'check', '--filter=a b', '', '--summarize=two  spaces'];
  assert.deepEqual((await turbowIn(dir, 'shared', {}, args)).turbo?.args, args);
});

test('a first argument other than shared, trusted or shared+builds is refused before anything runs', async () => {
  const ran = await turbowIn(checkout(REMOTE), 'build', { ...HOST(), ...TOKENS });
  assert.equal(ran.status, 2);
  assert.equal(ran.turbo, undefined);
  assert.match(ran.said.join('\n'), /usage: \.\/turbow <shared\|trusted\|shared\+builds> <turbo arguments>/);
});

/** Turbo's dry run of the task, as shared+builds asks for it in a job: the task's arguments, and no cache. */
const DRY = { env: uncached('local:r'), args: [...ARGS, '--dry=json'] };
/** A graph of check with the builds it reads: web's own, which a turbo.json of web may add, and ui's, which web imports. */
const GRAPH = JSON.stringify({
  tasks: [
    { taskId: '@acme/ui#build', package: '@acme/ui', task: 'build' },
    { taskId: '@acme/ui#check', package: '@acme/ui', task: 'check' },
    { taskId: 'web#build', package: 'web', task: 'build' },
    { taskId: 'web#check', package: 'web', task: 'check' },
  ],
});
/** The run of exactly those builds. */
const BUILDS = ['run', 'build', '--filter=@acme/ui', '--filter=web'];
/** What Turbo gets for the shared server of the cache host. */
const sharedOfHost = () => ({
  TURBO_API: hostShared(),
  TURBO_TEAM: 'acme-web',
  TURBO_TEAMID: '',
  TURBO_TOKEN: SHARED_TOKEN,
  TURBO_CACHE: 'local:rw,remote:rw',
});

test('outside a job, CI set or not, shared+builds is shared: one run of the task, against the shared server, the builds it reads included', async () => {
  const dir = checkout(REMOTE);
  for (const ci of [{}, { CI: 'true' }]) {
    const ran = await turbowIn(dir, 'shared+builds', { ...STRAY, ...ci, ...HOST(), ...TOKENS, STUB_DRY: GRAPH });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.deepEqual(ran.runs, [{ env: sharedOfHost(), args: ARGS }]);
    assert.equal(ran.said.length, 1, ran.said.join('\n'));
    assert.match(ran.said[0] ?? '', using('shared', hostShared()));
  }
});

test('in a job, shared+builds asks Turbo for the task’s graph, runs exactly its builds against the trusted server with the local cache, then the task against the shared one', async () => {
  const dir = checkout(REMOTE);
  const ran = await turbowIn(dir, 'shared+builds', { ...STRAY, ...JOB, ...HOST(), ...TOKENS, STUB_DRY: GRAPH });
  assert.equal(ran.status, 0, ran.said.join('\n'));
  assert.deepEqual(ran.runs, [
    DRY,
    {
      env: {
        TURBO_API: hostTrusted(),
        TURBO_TEAM: 'acme-web',
        TURBO_TEAMID: '',
        TURBO_TOKEN: TRUSTED_TOKEN,
        TURBO_CACHE: 'local:rw,remote:rw',
      },
      args: BUILDS,
    },
    { env: sharedOfHost(), args: ARGS },
  ]);
  assert.equal(ran.said.length, 2, ran.said.join('\n'));
  assert.match(ran.said[0] ?? '', using('trusted', hostTrusted()));
  assert.match(ran.said[1] ?? '', using('shared', hostShared()));
});

test('in a job, a task whose graph holds no build is the dry run and one run against the shared server, and asks for no trusted token', async () => {
  const dir = checkout(REMOTE);
  const ran = await turbowIn(dir, 'shared+builds', { ...JOB, ...HOST(), PLX_TURBO_SHARED_TOKEN: SHARED_TOKEN });
  assert.equal(ran.status, 0, ran.said.join('\n'));
  assert.deepEqual(ran.runs, [DRY, { env: sharedOfHost(), args: ARGS }]);
  assert.deepEqual(ran.said.length, 1, ran.said.join('\n'));
});

test('in a job without a trusted server that answers, or named, shared+builds runs the builds with the local cache alone, and says why in one line', async () => {
  const dir = checkout(REMOTE);
  for (const [named, why] of [
    [
      { ...HOST(), PLX_TURBO_TRUSTED: 'local' },
      /plx-ci setup found no trusted server that answers, so the builds that check and test read share the job's local cache$/,
    ],
    [{ PLX_TURBO_TRUSTED: silent }, /nothing answers at/],
    [{}, /the repo names no cache host \(turbo_cache_host\), and the environment no trusted server$/],
  ] as const) {
    const ran = await turbowIn(dir, 'shared+builds', { ...STRAY, ...JOB, ...named, ...TOKENS, STUB_DRY: GRAPH });
    const label = JSON.stringify(named);
    assert.equal(ran.status, 0, `${label}\n${ran.said.join('\n')}`);
    assert.deepEqual(ran.runs.slice(0, 2), [DRY, { env: uncached('local:rw'), args: BUILDS }], label);
    assert.deepEqual(ran.runs[2]?.args, ARGS, label);
    assert.match(ran.said[0] ?? '', /^turbow: without a remote cache: /, label);
    assert.match(ran.said[0] ?? '', why, label);
  }
});

test('in a job without node on PATH, shared+builds asks Turbo for no graph, and the task runs without a remote cache', async () => {
  const dir = checkout(REMOTE);
  const ran = await turbowIn(dir, 'shared+builds', { ...JOB, ...HOST(), ...TOKENS, STUB_DRY: GRAPH, PATH: noNode });
  assert.equal(ran.status, 0, ran.said.join('\n'));
  assert.deepEqual(ran.runs, [{ env: uncached('local:rw'), args: ARGS }]);
  assert.match(ran.said.join('\n'), /no node on PATH/);
});

test('in a job, a trusted server named without the trusted token fails shared+builds in one line, before the builds run', async () => {
  const ran = await turbowIn(checkout(REMOTE), 'shared+builds', {
    ...JOB,
    ...HOST(),
    PLX_TURBO_SHARED_TOKEN: SHARED_TOKEN,
    STUB_DRY: GRAPH,
  });
  assert.equal(ran.status, 1);
  assert.deepEqual(ran.runs, [DRY]);
  assert.equal(ran.said.length, 1, ran.said.join('\n'));
  assert.match(
    ran.said[0] ?? '',
    /^turbow: in a job of the forge, the builds that check and test read need a token .*PLX_TURBO_TRUSTED_TOKEN/,
  );
});

test('in a job, where the dry run or the run of the builds fails, nothing after it runs, and turbow exits with Turbo’s status', async () => {
  const dir = checkout(REMOTE);
  const dry = await turbowIn(dir, 'shared+builds', {
    ...JOB,
    ...HOST(),
    ...TOKENS,
    STUB_DRY: GRAPH,
    STUB_DRY_EXIT: '4',
  });
  assert.equal(dry.status, 4);
  assert.deepEqual(dry.runs, [DRY]);
  const built = await turbowIn(dir, 'shared+builds', { ...JOB, ...HOST(), ...TOKENS, STUB_DRY: GRAPH, STUB_EXIT: '3' });
  assert.equal(built.status, 3);
  assert.deepEqual(
    built.runs.map((run) => run.args),
    [DRY.args, BUILDS],
  );
});

test('shared+builds without the arguments run and a task is refused before anything runs', async () => {
  for (const args of [[], ['run'], ['check', '--filter=web']]) {
    const ran = await turbowIn(checkout(REMOTE), 'shared+builds', { ...JOB, ...HOST(), ...TOKENS }, args);
    assert.equal(ran.status, 2, JSON.stringify(args));
    assert.deepEqual(ran.runs, []);
    assert.match(ran.said.join('\n'), /usage: \.\/turbow shared\+builds run <task> <turbo arguments>/);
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
    'HTTPS://GITHUB.COM/ACME/WEB.GIT',
    'ssh://git@github.com:2222/acme/web',
    'https://user:token@github.com/acme/web.git',
  ]) {
    const ran = await turbowIn(checkout(remote), 'shared', { ...HOST(), ...TOKENS });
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
    const ran = await turbowIn(checkout(remote), 'shared', { ...HOST(), ...TOKENS });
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
    const ran = await turbowIn(checkout(remote), 'shared', { ...HOST(), ...TOKENS });
    assert.equal(ran.status, 0, ran.said.join('\n'));
    assert.deepEqual(ran.turbo?.env, uncached(), String(remote));
    assert.equal(ran.said.length, 1, ran.said.join('\n'));
    assert.match(ran.said[0] ?? '', /without a remote cache/);
    assert.match(ran.said[0] ?? '', why);
  }
});

// No job starts a cache server: the servers are the runner hosts' (plexus.ci.turbo_cache).

/** The job `name` of a rendered workflow, as text, up to the next job. */
const jobOf = (workflow: string, name: string): string =>
  new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n|(?![\\s\\S]))`, 'm').exec(workflow)?.[1] ?? '';

test('no workflow of a repo asks for the cache', async () => {
  for (const ci_strategy of ['github', 'byom'])
    for (const answers of SHAPES) {
      const result = await render({ ...answers, ci_strategy });
      for (const path of pathsOf(result).filter((p) => p.startsWith('.github/workflows/')))
        assert.doesNotMatch(textOf(result, path), /turbo-cache/, path);
    }
});

test('a package repo’s job repo is handed no secret, since it reads none', async () => {
  for (const private_packages_scope of ['', '@acme']) {
    const result = await render({ publishes_packages: true, private_packages_scope });
    for (const path of ['.github/workflows/on_pr.yml', '.github/workflows/on_push.yml']) {
      const repo = jobOf(textOf(result, path), 'repo');
      assert.match(repo, /plx-ci setup repo/, path);
      assert.doesNotMatch(repo, /secrets/, path);
    }
  }
});

test('this repo’s test workflow starts no cache server, and this repo has no step that would', () => {
  const workflows = join(import.meta.dirname, '..', '..', '..', '.github');
  const workflow = parse(readFileSync(join(workflows, 'workflows', 'test.yml'), 'utf8'));
  const steps: { uses?: string }[] = workflow.jobs.test.steps;
  assert.deepEqual(
    steps.filter((step) => step.uses?.includes('turbo-cache')),
    [],
  );
  assert.equal(existsSync(join(workflows, 'actions', 'turbo-cache')), false);
});
