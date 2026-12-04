// plx-ci setup in the job `repo` of a repo whose `publish` puts no image into a registry: a package repo, which
// publishes its packages to npm or to the forge's package registry, and an operations repo, which publishes nothing
// (`--publishes`). Such a repo has no server-actions key and pushes no image, and its on_push may be started by hand on
// any branch, for snapshot versions; what the job reads and hands is what its caches and its packages need.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runJob } from '../testing/job.ts';

const SERVICE_ACCOUNT = { OP_SERVICE_ACCOUNT_TOKEN: 'ops_service-account' };
const FORGE_RUNNER = { RUNNER_ENVIRONMENT: 'github-hosted' };
const CACHE_HOST = { PLX_TURBO_CACHE_HOST: 'cache.acme.internal' };
const OVERLAY_VAULT = {
  'op://acme-ci/netbird/setup-key': 'nb-setup-key-0123456789',
  'op://acme-ci/turbo-cache/shared-token': 'shared-token-0123456789',
  'op://acme-ci/turbo-cache/trusted-token': 'trusted-token-0123456789',
};
const PUBLISHES = ['npm', 'github', 'nothing'] as const;

for (const publishes of PUBLISHES) {
  test(`--publishes ${publishes}: the job reads no server-actions key and logs in to no image registry, and touches no vault it has nothing to read from`, () => {
    const job = runJob(['repo', '--publishes', publishes], { env: SERVICE_ACCOUNT, vault: OVERLAY_VAULT, noOp: true });
    assert.equal(job.status, 0, job.log);
    assert.deepEqual(
      job.calls.filter((c) => c.tool === 'op' || c.args.includes('--output')),
      [],
      'no read, and no op installed for none',
    );
    assert.deepEqual(job.output, {});
    assert.ok(!('DOCKER_CONFIG' in job.env), JSON.stringify(job.env));
    assert.equal(job.env.PLX_TURBO_TRUSTED, 'local', 'build replays its local cache, as in any repo job');
    // Said of every kind of repo alike: a package repo or an operations repo has no app.
    assert.match(job.log, /share the job’s local cache, so that each build runs once$/m);
    assert.doesNotMatch(job.log, /::warning::|server-actions/);
  });

  test(`--publishes ${publishes}: a run of on_push started by hand on any branch, without the vault, is not refused`, () => {
    const job = runJob(['repo', '--publishes', publishes], {
      env: { GITHUB_WORKFLOW: 'on_push', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_NAME: 'my-change' },
    });
    assert.equal(job.status, 0, job.log);
  });
}

test('--publishes github: the job is logged in to the forge’s package registry, and the owner’s scope is mapped to it', () => {
  const job = runJob(['repo', '--publishes', 'github'], {
    env: { GITHUB_REPOSITORY: 'Acme/packages', GITHUB_REPOSITORY_OWNER: 'Acme' },
  });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.env.NPM_CONFIG_USERCONFIG, join(job.temp, 'npm', 'npmrc'));
  assert.equal(
    readFileSync(join(job.temp, 'npm', 'npmrc'), 'utf8'),
    '//npm.pkg.github.com/:_authToken=ghs_job\n@acme:registry=https://npm.pkg.github.com\n',
    'the scope in lower case, as that registry requires',
  );
});

test('--publishes npm maps no scope: with private packages, the login alone', () => {
  const plain = runJob(['repo', '--publishes', 'npm'], {});
  assert.equal(plain.status, 0, plain.log);
  assert.ok(!('NPM_CONFIG_USERCONFIG' in plain.env));
  const job = runJob(['repo', '--publishes', 'npm', '--private-packages'], {});
  assert.equal(job.status, 0, job.log);
  assert.equal(readFileSync(job.env.NPM_CONFIG_USERCONFIG ?? '', 'utf8'), '//npm.pkg.github.com/:_authToken=ghs_job\n');
});

test('--publishes nothing on a forge runner of a repo with a cache host on netbird reads the overlay’s key and the caches’ tokens, and joins', () => {
  const job = runJob(['repo', '--publishes', 'nothing', '--overlay', 'netbird'], {
    env: { ...SERVICE_ACCOUNT, ...FORGE_RUNNER, ...CACHE_HOST },
    vault: OVERLAY_VAULT,
    cacheStatus: 200,
  });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    job.calls.filter((c) => c.tool === 'op' && c.args[0] === 'read').map((c) => c.args[1]),
    Object.keys(OVERLAY_VAULT),
  );
  assert.deepEqual(job.output, { joined: 'true' });
  assert.deepEqual(job.env, {
    PLX_TURBO_SHARED_TOKEN: 'shared-token-0123456789',
    PLX_TURBO_TRUSTED_TOKEN: 'trusted-token-0123456789',
  });
});

test('--publishes npm without a token, where the job would have joined, says in one line that it runs without the remote cache, and names no key', () => {
  const job = runJob(['repo', '--publishes', 'npm', '--overlay', 'netbird'], {
    env: { ...FORGE_RUNNER, ...CACHE_HOST },
    vault: OVERLAY_VAULT,
  });
  assert.equal(job.status, 0, job.log);
  assert.match(
    job.log,
    /^::warning::no token for the vault: reading nothing from it; the job runs without the remote cache$/m,
  );
  assert.doesNotMatch(job.log, /server-actions/);
});

test('--publishes npm in a run of on_push without a token, where the job would have joined, warns and goes on', () => {
  const job = runJob(['repo', '--publishes', 'npm', '--overlay', 'netbird'], {
    env: {
      ...FORGE_RUNNER,
      ...CACHE_HOST,
      GITHUB_WORKFLOW: 'on_push',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF_NAME: 'main',
    },
    vault: OVERLAY_VAULT,
  });
  assert.equal(job.status, 0, job.log);
  assert.match(
    job.log,
    /^::warning::no token for the vault: reading nothing from it; the job runs without the remote cache$/m,
  );
});
