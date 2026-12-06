// plx-ci setup in a job that pushes to its own repo as the tenant's GitHub App: the job that commits the changeset a
// bump owes (`changeset`), the job that takes a version (`update`) and the one that promotes an environment
// (`promote`), whose push of the environment's branch must start the pipeline there. The App's token is minted for the job's repo
// with the permissions the job needs, from the App's credentials on the forge, or without them from the vault.
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runJob } from '../testing/job.ts';

const APP = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});
const CLIENT_ID = 'Iv23acmeclientid';
/** The App's credentials as the forge hands them to the step: the variable GH_CLIENT_ID and the secret GH_PRIVATE_KEY. */
const FORGE_APP = { GH_CLIENT_ID: CLIENT_ID, GH_PRIVATE_KEY: APP.privateKey };

/**
 * `plx-ci setup <job>` as the forge starts it: a promote job names its environment and follows a run of the head of
 * its source (setupPromote.test.ts), whatever else is in `env`.
 */
const jobOf = (job: string, options: Parameters<typeof runJob>[1] = {}) =>
  job === 'promote'
    ? runJob([job, 'staging'], {
        ...options,
        marker: '---\nenvironments:\n  staging:\n    promotes_from: main\n---\n',
        origin: { main: 1 },
        env: (commits) => ({
          ...(typeof options.env === 'function' ? options.env(commits) : options.env),
          FOLLOWED_COMMIT: commits.main?.at(-1) ?? '',
        }),
      })
    : runJob([job], options);

/** A curl call's request: its method, URL, JWT and data. */
const requestOf = (input = '') => ({
  url: /^url = "(.*)"$/m.exec(input)?.[1],
  method: /^request = "(.*)"$/m.exec(input)?.[1],
  jwt: /^header = "Authorization: Bearer (.*)"$/m.exec(input)?.[1] ?? '',
  data: /^data = (.*)$/m.exec(input)?.[1],
});
const apiCalls = (job: ReturnType<typeof runJob>) =>
  job.calls.filter((c) => c.tool === 'curl').map((c) => requestOf(c.input));

/** The lines of a job's log before the first that is no mask. */
const masksFirst = (log: string): string[] => {
  const lines = log.split('\n');
  return lines.slice(
    0,
    lines.findIndex((l) => !l.startsWith('::add-mask::')),
  );
};

for (const [job, permissions] of [
  ['changeset', { contents: 'write' }],
  ['update', { contents: 'write', pull_requests: 'write', workflows: 'write' }],
  // A fast-forward that brings a changed workflow file onto the environment's branch needs workflows.
  ['promote', { contents: 'write', workflows: 'write' }],
] as const) {
  test(`${job === 'update' ? 'an' : 'a'} ${job} job is handed a token of the tenant’s App for its own repo, with ${Object.keys(permissions).join(', ')} write, from the forge’s credentials`, () => {
    const run = jobOf(job, { env: FORGE_APP });
    assert.equal(run.status, 0, run.log);
    assert.deepEqual(run.output, { 'app-token': 'ghs_web' });
    assert.ok(masksFirst(run.log).includes('::add-mask::ghs_web'), run.log);
    const [installation, token, ...more] = apiCalls(run);
    assert.equal(more.length, 0);
    assert.deepEqual(
      [installation?.method, installation?.url],
      ['GET', 'https://api.github.com/repos/acme/web/installation'],
    );
    assert.deepEqual(
      [token?.method, token?.url, JSON.parse(JSON.parse(token?.data ?? '""'))],
      ['POST', 'https://api.github.com/app/installations/42/access_tokens', { repositories: ['web'], permissions }],
    );
    for (const { jwt } of [installation, token]) {
      const [header = '', payload = '', signature = ''] = jwt.split('.');
      assert.ok(
        createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(APP.publicKey, signature, 'base64url'),
        'signed with the App’s key',
      );
      assert.equal(JSON.parse(Buffer.from(payload, 'base64url').toString()).iss, CLIENT_ID);
    }
    assert.deepEqual(
      run.calls.filter((c) => c.tool === 'op'),
      [],
      'the vault is not touched where the forge has the App’s credentials',
    );
    for (const line of APP.privateKey.trim().split('\n'))
      assert.ok(masksFirst(run.log).includes(`::add-mask::${line}`), line);
    assert.match(run.log, /GH_CLIENT_ID and the secret GH_PRIVATE_KEY/);
  });
}

const CONNECT = { OP_CONNECT_HOST: 'http://localhost:8080', OP_CONNECT_TOKEN: 'connect-token' };
const SERVICE_ACCOUNT = { OP_SERVICE_ACCOUNT_TOKEN: 'ops_service-account' };
/** What the vault acme-ci holds of the App. */
const VAULT = {
  'op://acme-ci/github-app/client-id': CLIENT_ID,
  'op://acme-ci/github-app/private-key': APP.privateKey.trim(),
};
const reads = (job: ReturnType<typeof runJob>) => job.calls.filter((c) => c.tool === 'op' && c.args[0] === 'read');

for (const [how, env, credentials, says] of [
  [
    'through the runner’s Connect server',
    CONNECT,
    ['OP_CONNECT_HOST', 'OP_CONNECT_TOKEN'],
    /through the runner’s Connect server/,
  ],
  ['with the service account', SERVICE_ACCOUNT, ['OP_SERVICE_ACCOUNT_TOKEN'], /with the service account/],
  [
    'through the Connect server alone where the step has both',
    { ...CONNECT, ...SERVICE_ACCOUNT },
    ['OP_CONNECT_HOST', 'OP_CONNECT_TOKEN'],
    /through the runner’s Connect server/,
  ],
] as const) {
  test(`without the forge’s credentials, the App’s are read from the vault, ${how}`, () => {
    const job = runJob(['update'], { env, vault: VAULT });
    assert.equal(job.status, 0, job.log);
    assert.deepEqual(
      reads(job).map((c) => c.args[1]),
      ['op://acme-ci/github-app/client-id', 'op://acme-ci/github-app/private-key'],
    );
    for (const read of reads(job))
      assert.deepEqual(
        Object.keys(read.seen)
          .filter((k) => k.startsWith('OP_'))
          .sort(),
        [...credentials],
      );
    assert.deepEqual(job.output, { 'app-token': 'ghs_web' });
    assert.match(job.log, says);
    assert.ok(!job.log.includes(`::add-mask::${CLIENT_ID}\n`), 'the client ID is no secret');
  });
}

test('a client ID on the forge without its key is no credential: the App’s are read from the vault', () => {
  const job = runJob(['changeset'], { env: { GH_CLIENT_ID: 'Iv23other', ...SERVICE_ACCOUNT }, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.equal(reads(job).length, 2);
  assert.equal(
    JSON.parse(Buffer.from(apiCalls(job)[0]?.jwt.split('.')[1] ?? '', 'base64url').toString()).iss,
    CLIENT_ID,
  );
});

test('with the forge’s credentials and the vault’s token, the vault is not read', () => {
  const job = runJob(['update'], { env: { ...FORGE_APP, ...SERVICE_ACCOUNT }, vault: VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    job.calls.filter((c) => c.tool === 'op' || c.args.includes('--output')),
    [],
    'nor op installed for it',
  );
});

test('a job on a runner without op installs it to read the App’s credentials from the vault', () => {
  const job = runJob(['changeset'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  assert.ok(
    reads(job).every((c) => c.path === `${job.temp}/op/bin/op`),
    'read by the op installed into the job’s temporary directory',
  );
});

for (const job of ['changeset', 'update', 'promote'] as const)
  test(`${job}: a job with neither the forge’s credentials nor the vault’s fails in one line that names both ways, and reads nothing`, () => {
    const run = jobOf(job, { vault: VAULT });
    assert.equal(run.status, 1, run.log);
    assert.deepEqual(run.calls, []);
    const lines = run.log.trim().split('\n');
    assert.equal(lines.length, 1, run.log);
    for (const name of ['GH_CLIENT_ID', 'GH_PRIVATE_KEY', 'github-app', 'OP_SERVICE_ACCOUNT_TOKEN', 'OP_CONNECT_HOST'])
      assert.ok(lines[0]?.includes(name), name);
    assert.deepEqual(run.output, {});
  });

/** The lines of a job's log that are no mask and name every one of `texts`. */
const linesNaming = (log: string, ...texts: string[]) =>
  log.split('\n').filter((l) => !l.startsWith('::add-mask::') && texts.every((t) => l.includes(t)));

for (const [apiStatus, says] of [
  [404, /is not installed on acme\/web, or may not write to it/],
  [401, /refused/],
] as const)
  test(`an App GitHub answers ${apiStatus} fails the job in one line that names the App and the job’s repo`, () => {
    const job = runJob(['update'], { env: FORGE_APP, apiStatus });
    assert.equal(job.status, 1, job.log);
    const [line, ...more] = linesNaming(job.log, CLIENT_ID, 'acme/web');
    assert.deepEqual(more, [], job.log);
    assert.match(line ?? '', says);
    assert.deepEqual(linesNaming(job.log, apiCalls(job)[0]?.jwt ?? ''), [], 'the JWT is in no line but its mask');
    assert.deepEqual(job.output, {});
  });

test('under --dry-run the App’s credentials are read and masked, and no API is called', () => {
  const job = runJob(['--dry-run', 'update'], { env: CONNECT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.equal(reads(job).length, 2);
  assert.deepEqual(apiCalls(job), []);
  assert.deepEqual(job.output, {});
  assert.match(job.log, /\[dry-run\] a token of the tenant’s App for acme\/web/);
});

for (const job of ['changeset', 'update'] as const)
  test(`${job}: with private packages, the job is logged in to the forge’s package registry with its own token, as a repo job is`, () => {
    const run = runJob([job, '--private-packages'], { env: FORGE_APP });
    assert.equal(run.status, 0, run.log);
    assert.deepEqual(Object.keys(run.env), ['NPM_CONFIG_USERCONFIG']);
    assert.equal(
      readFileSync(run.env.NPM_CONFIG_USERCONFIG ?? '', 'utf8'),
      '//npm.pkg.github.com/:_authToken=ghs_job\n',
    );
  });

test('the calls to the forge’s API see neither the App’s key nor the vault’s credentials', () => {
  for (const [args, env, vault] of [
    [['changeset'], { ...FORGE_APP, ...CONNECT, ...SERVICE_ACCOUNT }, {}],
    [['update'], { ...CONNECT, ...SERVICE_ACCOUNT }, VAULT],
    [['update'], { GH_PRIVATE_KEY: APP.privateKey, ...SERVICE_ACCOUNT }, VAULT],
  ] as const) {
    const job = runJob([...args], { env, vault });
    assert.equal(job.status, 0, job.log);
    const api = job.calls.filter((c) => c.tool === 'curl');
    assert.equal(api.length, 2, args[0]);
    for (const call of api) assert.deepEqual(call.seen, {}, `${args[0]} ${JSON.stringify(Object.keys(env))}`);
  }
});

/** The lines of a job's log that are no mask. */
const shown = (log: string) => log.split('\n').filter((l) => l && !l.startsWith('::add-mask::'));

test('the calls to the forge’s API give up after 10 s without a connection and after 30 s without an answer', () => {
  const job = runJob(['update'], { env: FORGE_APP });
  assert.equal(job.status, 0, job.log);
  for (const call of job.calls.filter((c) => c.tool === 'curl')) {
    assert.match(call.input ?? '', /^connect-timeout = 10$/m);
    assert.match(call.input ?? '', /^max-time = 30$/m);
  }
});

test('update: a forge that never answers fails the job in one line that names the App and the repo', () => {
  const run = runJob(['update'], { env: FORGE_APP, vault: VAULT, apiHangs: true });
  assert.equal(run.status, 1, run.log);
  const [line, ...more] = linesNaming(run.log, CLIENT_ID, 'acme/web');
  assert.deepEqual(more, [], run.log);
  assert.match(line ?? '', /did not answer/);
  assert.equal(shown(run.log).filter((l) => !/^the vault /.test(l)).length, 1, run.log);
});

test('a forge that is down fails the job in one line that names the App and the repo, with curl itself', () => {
  const job = runJob(['changeset'], { env: { ...FORGE_APP, GITHUB_API_URL: 'http://127.0.0.1:1' }, realCurl: true });
  assert.equal(job.status, 1, job.log);
  const [line, ...more] = linesNaming(job.log, CLIENT_ID, 'acme/web');
  assert.deepEqual(more, [], job.log);
  assert.match(line ?? '', /did not answer/);
  assert.equal(shown(job.log).length, 1, job.log);
});

test('a changeset job’s App not installed on its repo is told it may not write to it', () => {
  const job = runJob(['changeset'], { env: FORGE_APP, apiStatus: 404 });
  assert.equal(job.status, 1, job.log);
  assert.match(job.log, /is not installed on acme\/web, or may not write to it \(GitHub answered 404/);
});

test('the App’s key on the forge without its client ID is no credential: the App’s are read from the vault', () => {
  const job = runJob(['changeset'], { env: { GH_PRIVATE_KEY: APP.privateKey, ...SERVICE_ACCOUNT }, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    reads(job).map((c) => c.args[1]),
    ['op://acme-ci/github-app/client-id', 'op://acme-ci/github-app/private-key'],
  );
  assert.deepEqual(job.output, { 'app-token': 'ghs_web' });
});

test('nothing the install of op starts sees the App’s key that the forge handed without its client ID', () => {
  const job = runJob(['update'], {
    env: { GH_PRIVATE_KEY: APP.privateKey, ...SERVICE_ACCOUNT },
    vault: VAULT,
    noOp: true,
  });
  assert.equal(job.status, 0, job.log);
  const install = job.calls.filter(
    (c) => ['curl', 'unzip', 'gpg'].includes(c.tool) || (c.tool === 'op' && c.args[0] === '--version'),
  );
  assert.ok(install.length >= 7, 'the probe, the downloads, gpg, unzip and the installed op');
  for (const call of install) assert.ok(!('GH_PRIVATE_KEY' in call.seen), `${call.tool} ${call.args.join(' ')}`);
});

test('the JWT is masked before anything could print it', () => {
  const job = runJob(['changeset'], { env: FORGE_APP });
  assert.equal(job.status, 0, job.log);
  const { jwt } = apiCalls(job)[0] ?? { jwt: '' };
  assert.ok(jwt.length > 0);
  assert.ok(masksFirst(job.log).includes(`::add-mask::${jwt}`), job.log);
});
