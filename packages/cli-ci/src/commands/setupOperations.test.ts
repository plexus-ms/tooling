// plx-ci setup deploy in the operations repo itself, which deploys the third-party apps under its apps/: prepared as
// an app repo's deploy job is, the deploy key in an SSH agent and the overlay joined on a forge runner, but with no
// token of the tenant's App, since the inventory the deploy reads is in the job's own checkout. A checkout is the
// operations repo where its root marker lists the operations template, as plx tells it, whatever the repo is called.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { runJob } from '../testing/job.ts';

const CONNECT = { OP_CONNECT_HOST: 'http://localhost:8080', OP_CONNECT_TOKEN: 'connect-token' };
const SERVICE_ACCOUNT = { OP_SERVICE_ACCOUNT_TOKEN: 'ops_service-account' };
/** An operations repo the tenant called infra, which the option --operations-repo does not name. */
const OPERATIONS = { GITHUB_REPOSITORY: 'acme/infra' };
const MARKER = '---\ntemplates: [repo-operations]\n---\n';
const SSH_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');
const VAULT = {
  'op://acme-ci/deploy-ssh/private key?ssh-format=openssh': SSH_KEY,
  'op://acme-ci/netbird/setup-key': 'nb-setup-key-0123456789',
  'op://acme-ci/github-app/client-id': '587',
  'op://acme-ci/github-app/private-key': generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey,
};
const reads = (job: ReturnType<typeof runJob>) =>
  job.calls.filter((c) => c.tool === 'op' && c.args[0] === 'read').map((c) => c.args[1]);

test('a deploy job of the operations repo holds the deploy key in an agent, and reads and mints nothing of the App', () => {
  const job = runJob(['deploy'], { env: { ...CONNECT, ...OPERATIONS }, vault: VAULT, marker: MARKER });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(reads(job), ['op://acme-ci/deploy-ssh/private key?ssh-format=openssh']);
  assert.deepEqual(
    job.calls.filter((c) => c.tool === 'curl'),
    [],
  );
  assert.deepEqual(job.output, {});
  const socket = join(job.temp, 'ssh-agent.sock');
  assert.deepEqual(job.env, { DOCKER_CONFIG: join(job.temp, 'docker'), SSH_AUTH_SOCK: socket });
  assert.equal(job.calls.find((c) => c.tool === 'ssh-add')?.input, `${SSH_KEY}\n`);
});

/** The calls to the forge's API a job made, by method and URL. */
const asked = (job: ReturnType<typeof runJob>) =>
  job.calls.filter((c) => c.tool === 'curl').map((c) => /^url = "(.*)"$/m.exec(c.input ?? '')?.[1]);

for (const [what, marker] of [
  ['an app repo’s marker', '---\ntemplates: [repo-turbo]\n---\n'],
  ['no marker', undefined],
  ['a marker that cannot be read', '---\ntemplates: repo-operations\n---\n'],
] as const)
  test(`a deploy job of a repo called operations whose checkout has ${what} mints the token for the operations repo, as an app repo’s does`, () => {
    const job = runJob(['deploy'], {
      env: { ...CONNECT, GITHUB_REPOSITORY: 'acme/operations' },
      vault: VAULT,
      ...(marker === undefined ? {} : { marker }),
    });
    assert.equal(job.status, 0, job.log);
    assert.deepEqual(asked(job), [
      'https://api.github.com/repos/acme/operations/installation',
      'https://api.github.com/app/installations/42/access_tokens',
    ]);
    assert.deepEqual(job.output, { 'operations-token': 'ghs_operations' });
  });

test('on a forge runner, a deploy job of the operations repo on netbird joins the overlay and waits for its network map', () => {
  const job = runJob(['deploy', '--overlay', 'netbird'], {
    env: { ...SERVICE_ACCOUNT, ...OPERATIONS, RUNNER_ENVIRONMENT: 'github-hosted' },
    vault: VAULT,
    marker: MARKER,
  });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(job.output, { joined: 'true' });
  const up = job.calls.find((c) => c.tool === 'netbird' && c.args[0] === 'up');
  assert.deepEqual(up?.args, ['up', '--hostname', 'ci-41-deploy']);
  assert.ok(!job.calls.some((c) => c.tool === 'getent'), 'it waits for the map, not for a cache host');
});

test('under --dry-run a deploy job of the operations repo reads and masks the deploy key, and says nothing of a token', () => {
  const job = runJob(['--dry-run', 'deploy'], { env: { ...CONNECT, ...OPERATIONS }, vault: VAULT, marker: MARKER });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(reads(job), ['op://acme-ci/deploy-ssh/private key?ssh-format=openssh']);
  assert.doesNotMatch(job.log, /token of the tenant’s App/);
  assert.deepEqual([job.output, job.env], [{}, {}]);
});
