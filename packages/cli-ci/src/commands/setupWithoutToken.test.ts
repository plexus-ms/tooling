// plx-ci setup in a job that is handed no token for the vault, as the job of a pull request from a fork is (the
// forge gives it no secrets), and neither a Connect server on the runner: it reads nothing from the vault, says so
// in one line, and goes on with what needs none (§ 8.4 of the project's decisions).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { runJob } from '../testing/job.ts';

const FORGE_RUNNER = { RUNNER_ENVIRONMENT: 'github-hosted' };
const CACHE_HOST = { PLX_TURBO_CACHE_HOST: 'cache.acme.internal' };
const VAULT = { 'op://acme-ci/repo_web/server-actions-key': 'a-key' };
/** A pull request from a fork: a forge runner, the repo's cache host, the overlay, and no secret. */
const ON_PUSH = { GITHUB_WORKFLOW: 'on_push', GITHUB_REF_NAME: 'main', GITHUB_EVENT_NAME: 'push' };
const FORK = { ...FORGE_RUNNER, ...CACHE_HOST, GITHUB_WORKFLOW: 'on_pr', GITHUB_EVENT_NAME: 'pull_request' };

/** The one line the step says about it. */
const SAYS = /^no token for the vault: /m;

test('a repo job with no token reads nothing, and says so in one line', () => {
  const job = runJob(['repo', '--overlay', 'netbird'], { env: FORK, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    job.calls.filter((c) => c.tool === 'op'),
    [],
  );
  assert.equal(job.log.match(new RegExp(SAYS, 'gm'))?.length, 1, job.log);
  assert.match(job.log, /without the server-actions key and without the remote cache/);
  assert.ok(!/with the service account|Connect server/.test(job.log), 'it does not claim to have read the vault');
});

test('a job with no token hands no key and no cache token, and joins no overlay', () => {
  const job = runJob(['repo', '--overlay', 'netbird'], { env: FORK, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(job.output, {});
  assert.equal(job.log.match(/::add-mask::/g)?.length, 1, 'the registry login’s alone is masked');
  assert.ok(!job.calls.some((c) => ['netbird', 'apt-get', 'curl'].includes(c.tool)), 'no overlay, no download');
  for (const name of Object.keys(job.env)) assert.ok(!/TOKEN/.test(name), name);
});

test('a job with no token is still logged in to the forge’s registries with the job’s own token, which needs no vault', () => {
  const job = runJob(['repo', '--private-packages'], { env: FORK, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.env.DOCKER_CONFIG, join(job.temp, 'docker'));
  assert.equal(job.env.NPM_CONFIG_USERCONFIG, join(job.temp, 'npm', 'npmrc'));
});

test('a repo job of the workflow on_commit or on_pr reads nothing where it has no token, and one of on_push fails', () => {
  for (const GITHUB_WORKFLOW of ['on_commit', 'on_pr']) {
    const job = runJob(['repo'], { env: { GITHUB_WORKFLOW }, vault: VAULT });
    assert.equal(job.status, 0, `${GITHUB_WORKFLOW}\n${job.log}`);
  }
  const job = runJob(['repo'], { env: ON_PUSH, vault: VAULT });
  assert.equal(job.status, 1, job.log);
  assert.match(job.log, /on_push .*vault/);
  assert.match(job.log, /OP_SERVICE_ACCOUNT_TOKEN/);
  assert.deepEqual(job.output, {});
});

test('a deploy job with no token fails, since it cannot deploy', () => {
  const job = runJob(['deploy'], { env: { ...FORGE_RUNNER, ...ON_PUSH }, vault: VAULT });
  assert.equal(job.status, 1, job.log);
  assert.match(job.log, /OP_CONNECT_HOST and OP_CONNECT_TOKEN/);
  assert.match(job.log, /OP_SERVICE_ACCOUNT_TOKEN/);
  assert.ok(!SAYS.test(job.log), 'it does not go on as a job that deploys nothing');
});

test('a job with a token reads as before and says nothing of the kind', () => {
  const job = runJob(['repo'], { env: { OP_SERVICE_ACCOUNT_TOKEN: 'ops_x', GITHUB_WORKFLOW: 'on_pr' }, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.ok(!SAYS.test(job.log), job.log);
  assert.equal(job.output['server-actions-key'], 'a-key');
});
