// The step turbo-cache of this repo (.github/actions/turbo-cache), as a job
// runs it: its script's phases with GITHUB_OUTPUT and GITHUB_ENV as files of
// their own, and the wiring of its action.yml, which no machine but a runner
// of the forge runs. The newborn test (newborns/turbo-cache.test.ts) runs the
// phases around a real server.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';

const STEP = join(import.meta.dirname, '..', '..', '..', '.github', 'actions', 'turbo-cache');
const CACHES = [
  { cache: 'shared', variable: 'PLX_TURBO_SHARED', item: 'bucket-turbo', bucket: 'acme-ci-turbo' },
  { cache: 'trusted', variable: 'PLX_TURBO_TRUSTED', item: 'bucket-turbo-trusted', bucket: 'acme-ci-turbo-trusted' },
];

let scratch = '';
before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'plx-turbo-cache-step-'));
});
after(() => rmSync(scratch, { recursive: true, force: true }));

/** `KEY=value` lines of a runner's file. */
const pairs = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

let runs = 0;
/** One phase of the script, with nothing of the vault's credentials but `env`. */
function phase(name: string, env: Record<string, string>) {
  const n = runs++;
  const output = join(scratch, `output-${n}`);
  const githubEnv = join(scratch, `env-${n}`);
  writeFileSync(output, '');
  writeFileSync(githubEnv, '');
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OP_|GITHUB_|PLX_)/.test(key)));
  const ran = spawnSync('bash', [join(STEP, 'turbo-cache.sh'), name], {
    encoding: 'utf8',
    env: { ...base, GITHUB_OUTPUT: output, GITHUB_ENV: githubEnv, ...env },
  });
  assert.equal(ran.status, 0, ran.stderr);
  return {
    stdout: ran.stdout,
    outputs: pairs(readFileSync(output, 'utf8')),
    env: pairs(readFileSync(githubEnv, 'utf8')),
  };
}

const plan = (cache: string) =>
  phase('plan', { CACHE: cache, OWNER: 'acme', VAULT: 'acme-ci', SERVICE_ACCOUNT: 'true' });
const announce = (cache: string, keys: string, server = keys === 'success' ? 'success' : 'skipped') =>
  phase('announce', { CACHE: cache, KEYS: keys, SERVER: server, VAULT: 'acme-ci', PORT: '8585', TOKEN: 'job-token' });

test('plan names the vault item and the bucket of each cache', () => {
  for (const { cache, item, bucket } of CACHES) {
    const planned = plan(cache).outputs;
    assert.equal(planned.item, item, cache);
    assert.equal(planned.bucket, bucket, cache);
    assert.equal(planned.vault, 'acme-ci');
  }
});

test('plan masks the job’s token before anything prints it, and announce never prints it', () => {
  const planned = plan('trusted');
  const token = planned.outputs.token ?? '';
  assert.match(token, /^[0-9a-f]{64}$/);
  const lines = planned.stdout.split('\n');
  assert.equal(lines[0], `::add-mask::${token}`);
  assert.ok(!lines.slice(1).join('\n').includes(token), 'the token is printed once, in the mask command');
  const told = phase('announce', { CACHE: 'trusted', KEYS: 'success', SERVER: 'success', PORT: '8585', TOKEN: token });
  assert.ok(!told.stdout.includes(token));
});

test('announce tells turbow of the cache it was asked for, and never of the other', () => {
  for (const { cache, variable } of CACHES) {
    assert.deepEqual(announce(cache, 'success').env, {
      [variable]: 'http://127.0.0.1:8585',
      [`${variable}_TOKEN`]: 'job-token',
    });
    for (const [keys, server] of [
      ['skipped', 'skipped'],
      ['failure', 'skipped'],
      ['success', 'failure'],
    ])
      assert.deepEqual(announce(cache, keys, server).env, { [variable]: 'none' }, `${cache} ${keys} ${server}`);
  }
});

test('a job without the remote cache it asked for gets one warning on the run, naming the cause; a job with its server none', () => {
  for (const { cache, item } of CACHES) {
    const warnings = (stdout: string) => stdout.split('\n').filter((line) => line.startsWith('::warning '));
    for (const [keys, server, cause] of [
      ['skipped', 'skipped', /no vault/],
      ['failure', 'skipped', new RegExp(`${item}\\b.*the vault acme-ci`)],
      ['success', 'failure', /did not come up/],
    ] as const) {
      const said = warnings(announce(cache, keys, server).stdout);
      assert.equal(said.length, 1, `${cache} ${keys} ${server}: ${said.join('\n')}`);
      assert.match(said[0] ?? '', new RegExp(`^::warning title=Turbo runs without the ${cache} remote cache::`));
      assert.match(said[0] ?? '', cause);
    }
    assert.deepEqual(warnings(announce(cache, 'success').stdout), [], cache);
  }
});

/** The steps of action.yml, by id. */
function steps(): Record<string, { env?: Record<string, string>; 'continue-on-error'?: boolean; uses?: string }> {
  const action = parse(readFileSync(join(STEP, 'action.yml'), 'utf8'));
  return Object.fromEntries(action.runs.steps.map((step: { id?: string }) => [step.id, step]));
}

test('the server binds loopback whatever the job’s environment holds', () => {
  const server = steps().server;
  assert.match(server?.uses ?? '', /^brunojppb\/turbo-cache-server@[0-9a-f]{40} /);
  assert.equal(server?.env?.HOST, '127.0.0.1');
});

test('a server that does not come up fails no job: announce hears of it', () => {
  const { server, announce } = steps();
  assert.equal(server?.['continue-on-error'], true);
  assert.match(announce?.env?.SERVER ?? '', /^\$\{\{ steps\.server\.outcome \}\}$/);
});
