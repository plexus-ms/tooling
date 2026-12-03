// plx-ci setup in the job that takes a version, which runs `plx update`, and that asks the forge with `gh`: a runner
// without `gh` gets the pinned version from mise, and later steps find it first on the PATH. The fakes of
// testing/job.ts stand in for `gh` and mise.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { GH_VERSION } from '../core/gh.ts';
import { runJob } from '../testing/job.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});
const FORGE_APP = { GH_CLIENT_ID: 'Iv23acmeclientid', GH_PRIVATE_KEY: privateKey };
const mise = (job: ReturnType<typeof runJob>) => job.calls.filter((c) => c.tool === 'mise');

test('an update job on a runner with gh installs nothing and hands no path', () => {
  const job = runJob(['update'], { env: FORGE_APP });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    job.calls.filter((c) => c.tool === 'gh').map((c) => c.args),
    [['--version']],
  );
  assert.deepEqual(mise(job), []);
  assert.deepEqual(job.path, []);
});

test('an update job on a runner without gh installs the pinned version with mise, outside the checkout, and puts it first on the PATH', () => {
  const job = runJob(['update'], { env: FORGE_APP, without: ['gh'] });
  assert.equal(job.status, 0, job.log);
  const [install, binPaths, ...more] = mise(job);
  assert.equal(more.length, 0);
  assert.deepEqual(install?.args, ['install', `gh@${GH_VERSION}`]);
  assert.deepEqual(binPaths?.args, ['bin-paths', `gh@${GH_VERSION}`]);
  for (const call of [install, binPaths]) assert.equal(call?.cwd, job.temp, 'where no config of the checkout is read');
  assert.deepEqual(job.path, [join(dirname(job.temp), 'mise', 'installs', 'gh', GH_VERSION, 'bin')]);
  assert.match(job.log, new RegExp(`installed gh ${GH_VERSION.replaceAll('.', '\\.')}`));
  assert.deepEqual(job.output, { 'app-token': 'ghs_web' });
});

test('an update job on a runner without gh and without mise fails in one line that names both', () => {
  const job = runJob(['update'], { env: FORGE_APP, without: ['gh', 'mise'] });
  assert.equal(job.status, 1, job.log);
  assert.match(job.log, /cannot install gh: mise is not on this runner/);
  assert.deepEqual(job.output, {});
});

test('a changeset job asks nothing of gh', () => {
  const job = runJob(['changeset'], { env: FORGE_APP, without: ['gh'] });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    job.calls.filter((c) => c.tool === 'gh' || c.tool === 'mise'),
    [],
  );
});

test('under --dry-run nothing is installed and no path is handed', () => {
  const job = runJob(['--dry-run', 'update'], { env: FORGE_APP, without: ['gh'] });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(mise(job), []);
  assert.deepEqual(job.path, []);
  assert.match(job.log, /\[dry-run\].*gh/);
});

test('the version is the one the environment image carries', () => {
  const image = readFileSync(
    join(import.meta.dirname, '../../../../ansible/ci/roles/actions_runners/files/ci-runner/mise.toml'),
    'utf8',
  );
  assert.match(image, new RegExp(`^gh = "${GH_VERSION.replaceAll('.', '\\.')}"$`, 'm'));
});

test('nothing the install of gh starts sees the vault’s credentials or the App’s key', () => {
  const job = runJob(['update'], {
    env: { GH_CLIENT_ID: 'Iv23other', OP_SERVICE_ACCOUNT_TOKEN: 'ops_x', GH_PRIVATE_KEY: '' },
    vault: {
      'op://acme-ci/github-app/client-id': 'Iv23acmeclientid',
      'op://acme-ci/github-app/private-key': privateKey,
    },
    without: ['gh'],
  });
  assert.equal(job.status, 0, job.log);
  const started = job.calls.filter((c) => c.tool === 'gh' || c.tool === 'mise');
  assert.equal(started.length, 2, 'the install and the question for its directory');
  for (const call of started) assert.deepEqual(call.seen, {}, `${call.tool} ${call.args.join(' ')}`);
  const forge = runJob(['update'], { env: FORGE_APP, without: ['gh'] });
  assert.equal(forge.status, 0, forge.log);
  for (const call of forge.calls.filter((c) => c.tool === 'mise')) assert.deepEqual(call.seen, {}, call.args.join(' '));
});

test('an update job finds or installs gh before it mints the token, so that a runner without mise fails before any token exists', () => {
  const failed = runJob(['update'], { env: FORGE_APP, without: ['gh', 'mise'] });
  assert.equal(failed.status, 1, failed.log);
  assert.deepEqual(
    failed.calls.filter((c) => c.tool === 'curl'),
    [],
  );
  const job = runJob(['update'], { env: FORGE_APP, without: ['gh'] });
  assert.equal(job.status, 0, job.log);
  const order = job.calls.map((c) => c.tool);
  assert.ok(order.lastIndexOf('mise') < order.indexOf('curl'), order.join(', '));
});

test('the question whether the runner has gh is asked without the vault’s credentials or the App’s key', () => {
  const job = runJob(['update'], { env: { ...FORGE_APP, OP_SERVICE_ACCOUNT_TOKEN: 'ops_x' } });
  assert.equal(job.status, 0, job.log);
  const [probe] = job.calls.filter((c) => c.tool === 'gh');
  assert.deepEqual(probe?.args, ['--version']);
  assert.deepEqual(probe?.seen, {});
});
