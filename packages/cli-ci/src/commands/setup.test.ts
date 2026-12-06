// plx-ci setup as a job of the forge runs it: a process with the forge's
// variables and files, and fakes for the vault's CLI and every other tool on
// the PATH (testing/job.ts).
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runJob } from '../testing/job.ts';

const KEY_REF = 'op://acme-ci/repo_web/server-actions-key';
const KEY = 'c2VydmVyLWFjdGlvbnMta2V5LWZvci10ZXN0cw==';

/** What the vault acme-ci holds for a repo job. */
const VAULT = { [KEY_REF]: KEY };

const CONNECT = { OP_CONNECT_HOST: 'http://localhost:8080', OP_CONNECT_TOKEN: 'connect-token' };
const SERVICE_ACCOUNT = { OP_SERVICE_ACCOUNT_TOKEN: 'ops_service-account' };

/** The vault's credentials each `op` call saw. */
const credentialsOf = (calls: ReturnType<typeof runJob>['calls']) =>
  calls
    .filter((c) => c.tool === 'op' && c.args[0] === 'read')
    .map((c) =>
      Object.keys(c.seen)
        .filter((k) => k.startsWith('OP_'))
        .sort(),
    );

test('with the runner’s Connect server, the vault is read through it', () => {
  const job = runJob(['repo'], { env: CONNECT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(credentialsOf(job.calls), [['OP_CONNECT_HOST', 'OP_CONNECT_TOKEN']]);
  assert.match(job.log, /through the runner’s Connect server/);
});

test('without one, the vault is read with the service account', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(credentialsOf(job.calls), [['OP_SERVICE_ACCOUNT_TOKEN']]);
  assert.match(job.log, /with the service account/);
});

test('with both, the Connect server alone: op never sees the service account’s token', () => {
  const job = runJob(['repo'], { env: { ...CONNECT, ...SERVICE_ACCOUNT }, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(credentialsOf(job.calls), [['OP_CONNECT_HOST', 'OP_CONNECT_TOKEN']]);
});

test('a Connect server’s address without its token is no Connect server', () => {
  const job = runJob(['repo'], { env: { OP_CONNECT_HOST: CONNECT.OP_CONNECT_HOST, ...SERVICE_ACCOUNT }, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(credentialsOf(job.calls), [['OP_SERVICE_ACCOUNT_TOKEN']]);
});

test('with neither, a deploy job fails in one line that names both, and nothing is read', () => {
  const job = runJob(['deploy'], { vault: VAULT });
  assert.equal(job.status, 1, job.log);
  assert.deepEqual(credentialsOf(job.calls), []);
  assert.match(job.log, /OP_CONNECT_HOST and OP_CONNECT_TOKEN/);
  assert.match(job.log, /OP_SERVICE_ACCOUNT_TOKEN/);
});

test('an item the vault does not hold fails the job, naming the reference', () => {
  const job = runJob(['repo'], { env: CONNECT, vault: {} });
  assert.equal(job.status, 1, job.log);
  assert.match(job.log, /op:\/\/acme-ci\/repo_web\/server-actions-key/);
});

/** The lines of a job's log before the first that is no mask. */
const masksFirst = (log: string): string[] => {
  const lines = log.split('\n');
  return lines.slice(
    0,
    lines.findIndex((l) => !l.startsWith('::add-mask::')),
  );
};

test('a repo job hands the server-actions key to later steps as an output, masked before anything is printed', () => {
  const job = runJob(['repo'], { env: CONNECT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.output['server-actions-key'], KEY);
  assert.ok(masksFirst(job.log).includes(`::add-mask::${KEY}`), job.log);
  assert.equal(job.log.split(KEY).length, 2, 'the key is in the log once, in its mask');
});

test('the server-actions key is in no variable of the job', () => {
  const job = runJob(['repo', '--private-packages'], { env: SERVICE_ACCOUNT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  for (const [name, value] of Object.entries(job.env)) assert.ok(!value.includes(KEY), name);
});

test('a repo job is logged in to the forge’s image registry with its own token, in a Docker config of the job’s own', () => {
  const job = runJob(['repo'], { env: CONNECT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    Object.keys(job.env),
    ['DOCKER_CONFIG', 'PLX_TURBO_TRUSTED'],
    'and the local cache, as no server is named',
  );
  assert.equal(job.env.DOCKER_CONFIG, join(job.temp, 'docker'));
  const config = JSON.parse(readFileSync(join(job.temp, 'docker', 'config.json'), 'utf8'));
  const auth = Buffer.from('octocat:ghs_job').toString('base64');
  assert.deepEqual(config, { auths: { 'ghcr.io': { auth } } });
  assert.ok(masksFirst(job.log).includes(`::add-mask::${auth}`), 'the job’s token, encoded, is masked as the token is');
});

test('a repo job that installs private packages is logged in to the forge’s package registry too', () => {
  const job = runJob(['repo', '--private-packages'], { env: CONNECT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.env.NPM_CONFIG_USERCONFIG, join(job.temp, 'npm', 'npmrc'));
  assert.equal(readFileSync(join(job.temp, 'npm', 'npmrc'), 'utf8'), '//npm.pkg.github.com/:_authToken=ghs_job\n');
});

test('the logins are the job’s alone: each file 0600 in a directory 0700', () => {
  const job = runJob(['repo', '--private-packages'], { env: CONNECT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  const config = join(job.env.DOCKER_CONFIG ?? '', 'config.json');
  const npmrc = job.env.NPM_CONFIG_USERCONFIG ?? '';
  const modes = [dirname(config), config, dirname(npmrc), npmrc].map((path) => statSync(path).mode & 0o777);
  assert.deepEqual(modes, [0o700, 0o600, 0o700, 0o600]);
});

test('under --dry-run the vault is read and masked, and nothing is handed or written', () => {
  const job = runJob(['--dry-run', 'repo', '--private-packages'], { env: CONNECT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  assert.ok(masksFirst(job.log).includes(`::add-mask::${KEY}`), job.log);
  assert.deepEqual([job.output, job.env], [{}, {}]);
  assert.deepEqual(readdirSync(job.temp), []);
});

const SSH_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
  'QyNTUxOQAAACDfakefakefakefakefakefakefakefakefakefakefakeAAAA',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');
const SSH_REF = 'op://acme-ci/deploy-ssh/private key?ssh-format=openssh';
const APP = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});
/** The App's client ID: as short and numeric as a port, which the old pipeline's masking found inside a hash. */
const CLIENT_ID = '587';

/** What the vault acme-ci holds for a deploy job. */
const DEPLOY_VAULT = {
  [SSH_REF]: SSH_KEY,
  'op://acme-ci/github-app/client-id': CLIENT_ID,
  'op://acme-ci/github-app/private-key': APP.privateKey.trim(),
};

test('a deploy job’s SSH agent holds the deploy key, and the agent’s socket is a variable of the job', () => {
  const job = runJob(['deploy'], { env: CONNECT, vault: DEPLOY_VAULT });
  assert.equal(job.status, 0, job.log);
  const socket = join(job.temp, 'ssh-agent.sock');
  assert.deepEqual(job.env, { DOCKER_CONFIG: join(job.temp, 'docker'), SSH_AUTH_SOCK: socket });
  assert.deepEqual(job.calls.find((c) => c.tool === 'ssh-agent')?.args, ['-a', socket]);
  const add = job.calls.find((c) => c.tool === 'ssh-add');
  assert.deepEqual([add?.args, add?.seen.SSH_AUTH_SOCK, add?.input], [['-'], socket, `${SSH_KEY}\n`]);
  for (const line of SSH_KEY.split('\n')) assert.ok(masksFirst(job.log).includes(`::add-mask::${line}`), line);
  assert.ok(
    !job.calls.some((c) => c.tool === 'op' && c.args[1] === KEY_REF),
    'a deploy job reads no server-actions key',
  );
});

test('a deploy job is logged in to the forge’s image registry with its own token, which plx deploy reads the digests with', () => {
  const job = runJob(['deploy'], { env: CONNECT, vault: DEPLOY_VAULT });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.env.DOCKER_CONFIG, join(job.temp, 'docker'));
  const config = join(job.temp, 'docker', 'config.json');
  const auth = Buffer.from('octocat:ghs_job').toString('base64');
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), { auths: { 'ghcr.io': { auth } } });
  assert.deepEqual(
    [dirname(config), config].map((path) => statSync(path).mode & 0o777),
    [0o700, 0o600],
  );
  assert.ok(masksFirst(job.log).includes(`::add-mask::${auth}`), 'the job’s token, encoded, is masked as the token is');
});

test('a key pasted into a one-line field gets its lines back before the agent reads it', () => {
  const vault = { ...DEPLOY_VAULT, [SSH_REF]: SSH_KEY.replaceAll('\n', ' ') };
  const job = runJob(['deploy'], { env: CONNECT, vault });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.calls.find((c) => c.tool === 'ssh-add')?.input, `${SSH_KEY}\n`);
});

test('with -v, a key pasted into a one-line field shows no line that was not masked before it', () => {
  const pasted = (key: string) => key.trim().replaceAll('\n', ' ');
  const vault = {
    ...DEPLOY_VAULT,
    [SSH_REF]: pasted(SSH_KEY),
    'op://acme-ci/github-app/private-key': pasted(APP.privateKey),
  };
  const job = runJob(['-v', 'deploy'], { env: CONNECT, vault });
  assert.equal(job.status, 0, job.log);
  const lines = job.log.split('\n');
  for (const keyLine of [...SSH_KEY.split('\n'), ...APP.privateKey.trim().split('\n')]) {
    const masked = lines.indexOf(`::add-mask::${keyLine}`);
    const shown = lines.findIndex((l) => !l.startsWith('::add-mask::') && l.includes(keyLine));
    assert.ok(masked >= 0 && (shown < 0 || masked < shown), `${keyLine} is masked before it is shown`);
  }
  assert.ok(
    lines.some((l) => !l.startsWith('::add-mask::') && l.includes(SSH_KEY.split('\n')[1] ?? '')),
    'the key’s input is shown with -v, which is what the masks are for',
  );
});

/** The JWT a curl call authorized with, and the request's data. */
const requestOf = (input = '') => ({
  url: /^url = "(.*)"$/m.exec(input)?.[1],
  method: /^request = "(.*)"$/m.exec(input)?.[1],
  jwt: /^header = "Authorization: Bearer (.*)"$/m.exec(input)?.[1] ?? '',
  data: /^data = (.*)$/m.exec(input)?.[1],
});

test('a deploy job is handed a token of the tenant’s App that may read the operations repo, and nothing more', () => {
  const job = runJob(['deploy'], { env: SERVICE_ACCOUNT, vault: DEPLOY_VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(job.output, { 'operations-token': 'ghs_operations' });
  assert.ok(masksFirst(job.log).includes('::add-mask::ghs_operations'));
  const [installation, token] = job.calls.filter((c) => c.tool === 'curl').map((c) => requestOf(c.input));
  assert.deepEqual(
    [installation?.method, installation?.url],
    ['GET', 'https://api.github.com/repos/acme/operations/installation'],
  );
  assert.deepEqual(
    [token?.method, token?.url, JSON.parse(JSON.parse(token?.data ?? '""'))],
    [
      'POST',
      'https://api.github.com/app/installations/42/access_tokens',
      { repositories: ['operations'], permissions: { contents: 'read' } },
    ],
  );
  for (const { jwt } of [installation, token]) {
    const [header = '', payload = '', signature = ''] = jwt.split('.');
    assert.ok(
      createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(APP.publicKey, signature, 'base64url'),
      'signed with the App’s key',
    );
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    assert.equal(claims.iss, CLIENT_ID);
    assert.ok(claims.exp - claims.iat <= 600, 'no longer than GitHub allows');
  }
});

/** The lines of a job's log that are no mask and name `text`. */
const linesNaming = (log: string, ...texts: string[]) =>
  log.split('\n').filter((l) => !l.startsWith('::add-mask::') && texts.every((t) => l.includes(t)));

test('an App not installed on the operations repo fails the job in one line that names the App and the repo', () => {
  const job = runJob(['deploy'], { env: CONNECT, vault: DEPLOY_VAULT, apiStatus: 404 });
  assert.equal(job.status, 1, job.log);
  const [line, ...more] = linesNaming(job.log, CLIENT_ID, 'acme/operations');
  assert.deepEqual(more, [], job.log);
  assert.match(line ?? '', /not installed/);
  assert.doesNotMatch(job.log, /curl -K - exited/);
  const { jwt } = requestOf(job.calls.find((c) => c.tool === 'curl')?.input);
  assert.deepEqual(linesNaming(job.log, jwt), [], 'the JWT is in no line but its mask');
});

test('a key or client ID GitHub refuses fails the job in one line that names the App and the repo, and tells it from the above', () => {
  const job = runJob(['deploy'], { env: CONNECT, vault: DEPLOY_VAULT, apiStatus: 401 });
  assert.equal(job.status, 1, job.log);
  const [line, ...more] = linesNaming(job.log, CLIENT_ID, 'acme/operations');
  assert.deepEqual(more, [], job.log);
  assert.match(line ?? '', /refused/);
  assert.doesNotMatch(line ?? '', /not installed/);
  assert.doesNotMatch(job.log, /curl -K - exited/);
  const { jwt } = requestOf(job.calls.find((c) => c.tool === 'curl')?.input);
  assert.deepEqual(linesNaming(job.log, jwt), [], 'the JWT is in no line but its mask');
});

test('under --dry-run a deploy job reads and masks, and calls nothing: no API, no agent', () => {
  const job = runJob(['--dry-run', 'deploy'], { env: CONNECT, vault: DEPLOY_VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    job.calls.map((c) => c.tool),
    ['op', 'op', 'op', 'op'],
    'the probe for op, then the three reads',
  );
  assert.deepEqual([job.output, job.env], [{}, {}]);
});

test('the operations repo is the one the tenant names', () => {
  const job = runJob(['deploy', '--operations-repo', 'ops'], { env: CONNECT, vault: DEPLOY_VAULT });
  assert.equal(job.status, 0, job.log);
  assert.match(job.calls.find((c) => c.tool === 'curl')?.input ?? '', /\/repos\/acme\/ops\/installation/);
});

test('the App’s client ID is read as no secret and is not masked, as the port of a relay should have been', () => {
  const job = runJob(['deploy'], { env: CONNECT, vault: DEPLOY_VAULT });
  assert.equal(job.status, 0, job.log);
  assert.ok(!job.log.includes(`::add-mask::${CLIENT_ID}\n`), job.log);
});

const FORGE_RUNNER = { RUNNER_ENVIRONMENT: 'github-hosted' };
const SLOT = { RUNNER_ENVIRONMENT: 'self-hosted' };
/** The repo names the tenant's cache host, as mise's environment hands it to every step. */
const CACHE_HOST = { PLX_TURBO_CACHE_HOST: 'cache.acme.internal' };
const SETUP_KEY = 'nb-setup-key-0123456789';
const OVERLAY_VAULT = {
  'op://acme-ci/netbird/setup-key': SETUP_KEY,
  'op://acme-ci/turbo-cache/shared-token': 'shared-token-0123456789',
  'op://acme-ci/turbo-cache/trusted-token': 'trusted-token-0123456789',
};
const opReads = (job: ReturnType<typeof runJob>) => job.calls.filter((c) => c.tool === 'op').map((c) => c.args[1]);

test('on a forge runner, a repo job of a repo with a cache host on netbird joins the overlay and is handed both caches’ tokens', () => {
  const job = runJob(['repo', '--overlay', 'netbird'], {
    env: { ...SERVICE_ACCOUNT, ...FORGE_RUNNER, ...CACHE_HOST },
    vault: { ...VAULT, ...OVERLAY_VAULT },
    cacheStatus: 200,
  });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(job.env, {
    DOCKER_CONFIG: join(job.temp, 'docker'),
    PLX_TURBO_SHARED_TOKEN: 'shared-token-0123456789',
    PLX_TURBO_TRUSTED_TOKEN: 'trusted-token-0123456789',
  });
  assert.equal(job.output.joined, 'true');
  for (const secret of [SETUP_KEY, 'shared-token-0123456789', 'trusted-token-0123456789'])
    assert.ok(masksFirst(job.log).includes(`::add-mask::${secret}`), secret);
  const up = job.calls.find((c) => c.tool === 'netbird' && c.args[0] === 'up');
  assert.deepEqual([up?.args, up?.seen.NB_SETUP_KEY], [['up', '--hostname', 'ci-41-repo'], SETUP_KEY]);
  assert.ok(
    job.calls.some((c) => c.tool === 'apt-get' && c.args.some((a) => /^netbird=\d+\.\d+\.\d+$/.test(a))),
    'the client at a pinned version',
  );
  assert.deepEqual(job.calls.find((c) => c.tool === 'getent')?.args, ['hosts', 'cache.acme.internal']);
});

test('on a slot a job joins nothing and reads no cache token: the slot is on the overlay and carries its host’s', () => {
  for (const args of [
    ['repo', '--overlay', 'netbird'],
    ['deploy', '--overlay', 'netbird'],
  ]) {
    const job = runJob(args, {
      env: { ...CONNECT, ...SLOT, ...CACHE_HOST },
      vault: { ...VAULT, ...DEPLOY_VAULT, ...OVERLAY_VAULT },
    });
    assert.equal(job.status, 0, job.log);
    assert.ok(!job.calls.some((c) => c.tool === 'netbird' || c.tool === 'sudo'), args[0]);
    assert.ok(!opReads(job).some((ref) => /netbird|turbo-cache/.test(ref ?? '')), args[0]);
    assert.ok(!('joined' in job.output), args[0]);
  }
});

test('on a forge runner, a repo job joins nothing where the repo names no cache host or no overlay', () => {
  for (const [args, env] of [
    [['repo', '--overlay', 'netbird'], {}],
    [['repo', '--overlay', 'none'], CACHE_HOST],
    [['repo'], CACHE_HOST],
  ] as const) {
    const job = runJob([...args], { env: { ...SERVICE_ACCOUNT, ...FORGE_RUNNER, ...env }, vault: VAULT });
    assert.equal(job.status, 0, job.log);
    assert.ok(!job.calls.some((c) => c.tool === 'netbird'), args.join(' '));
    // And so it reaches no trusted server, and takes the local cache.
    assert.deepEqual(Object.keys(job.env), ['DOCKER_CONFIG', 'PLX_TURBO_TRUSTED'], args.join(' '));
  }
});

test('on a forge runner, a deploy job on netbird joins the overlay and waits for its network map', () => {
  const job = runJob(['deploy', '--overlay', 'netbird'], {
    env: { ...SERVICE_ACCOUNT, ...FORGE_RUNNER },
    vault: { ...DEPLOY_VAULT, ...OVERLAY_VAULT },
  });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.output.joined, 'true');
  assert.ok(job.calls.some((c) => c.tool === 'netbird' && c.args[0] === 'status'));
  assert.ok(!opReads(job).some((ref) => /turbo-cache/.test(ref ?? '')), 'a deploy job needs no cache');
});

test('a repo job whose join fails goes on without the remote cache, and says so on the run', () => {
  const job = runJob(['repo', '--overlay', 'netbird'], {
    env: { ...SERVICE_ACCOUNT, ...FORGE_RUNNER, ...CACHE_HOST },
    vault: { ...VAULT, ...OVERLAY_VAULT },
    netbirdFails: true,
  });
  assert.equal(job.status, 0, job.log);
  assert.match(job.log, /^::warning::.*overlay/m);
  assert.ok(!('joined' in job.output));
  assert.equal(job.output['server-actions-key'], KEY);
});

test('a deploy job whose join fails fails', () => {
  const job = runJob(['deploy', '--overlay', 'netbird'], {
    env: { ...SERVICE_ACCOUNT, ...FORGE_RUNNER },
    vault: { ...DEPLOY_VAULT, ...OVERLAY_VAULT },
    netbirdFails: true,
  });
  assert.equal(job.status, 1, job.log);
  assert.match(job.log, /refused the setup key/);
});

test('a deploy job waits for the network map, never for the cache host its repo names: the cache host is the repo job’s', () => {
  const job = runJob(['deploy', '--overlay', 'netbird'], {
    env: { ...SERVICE_ACCOUNT, ...FORGE_RUNNER, ...CACHE_HOST },
    vault: { ...DEPLOY_VAULT, ...OVERLAY_VAULT },
  });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.output.joined, 'true');
  assert.ok(!job.calls.some((c) => c.tool === 'getent'), 'no wait for the cache host');
  assert.ok(
    job.calls.filter((c) => c.tool === 'netbird' && c.args[0] === 'status').length >= 2,
    'the map is asked for',
  );
  assert.ok(!opReads(job).some((ref) => /turbo-cache/.test(ref ?? '')), 'a deploy job reads no cache token');
});

/** A repo slot's environment: its host's two servers on loopback, and their tokens. */
const SLOT_CACHES = {
  PLX_TURBO_SHARED: 'http://127.0.0.1:8585',
  PLX_TURBO_SHARED_TOKEN: 'slot-shared-token',
  PLX_TURBO_TRUSTED: 'http://127.0.0.1:8586',
  PLX_TURBO_TRUSTED_TOKEN: 'slot-trusted-token',
};
/** The requests a job made of a cache server's status. */
const asked = (job: ReturnType<typeof runJob>) =>
  job.calls.filter((c) => c.tool === 'curl' && /\/v8\/artifacts\/status"$/m.test(c.input ?? ''));

test('a repo job that names no trusted server hands the runs that would use it the job’s local cache, and asks nothing', () => {
  for (const env of [
    CONNECT,
    { ...SERVICE_ACCOUNT, ...FORGE_RUNNER },
    { ...CONNECT, ...SLOT, PLX_TURBO_TRUSTED: '', PLX_TURBO_CACHE_HOST: '' },
  ]) {
    const job = runJob(['repo'], { env, vault: VAULT });
    assert.equal(job.status, 0, job.log);
    assert.equal(job.env.PLX_TURBO_TRUSTED, 'local', JSON.stringify(env));
    assert.deepEqual(asked(job), []);
    assert.match(
      job.log,
      /^without a trusted remote cache: the repo names no cache host.*; the runs that would use it share the job’s local cache, so that each build runs once$/m,
    );
  }
});

test('a repo job whose trusted server does not answer, or refuses the token, hands the job’s local cache', () => {
  for (const cacheStatus of [undefined, 401, 500]) {
    const job = runJob(['repo'], { env: { ...CONNECT, ...SLOT, ...SLOT_CACHES }, vault: VAULT, cacheStatus });
    assert.equal(job.status, 0, job.log);
    assert.equal(job.env.PLX_TURBO_TRUSTED, 'local', String(cacheStatus));
    assert.equal(asked(job).length, 1, String(cacheStatus));
    assert.match(job.log, /^without a trusted remote cache: the trusted server does not answer/m);
    assert.ok(!job.log.includes('127.0.0.1:8586'), 'the line names the case, not the server');
  }
});

test('with curl itself, a trusted server where nothing listens is one that does not answer', () => {
  const job = runJob(['repo'], {
    env: { ...CONNECT, ...SLOT, ...SLOT_CACHES, PLX_TURBO_TRUSTED: 'http://127.0.0.1:1' },
    vault: VAULT,
    realCurl: true,
  });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.env.PLX_TURBO_TRUSTED, 'local');
});

test('a forge runner’s repo job whose join fails hands the job’s local cache', () => {
  const job = runJob(['repo', '--overlay', 'netbird'], {
    env: { ...SERVICE_ACCOUNT, ...FORGE_RUNNER, ...CACHE_HOST },
    vault: { ...VAULT, ...OVERLAY_VAULT },
    netbirdFails: true,
    cacheStatus: 200,
  });
  assert.equal(job.status, 0, job.log);
  assert.equal(job.env.PLX_TURBO_TRUSTED, 'local');
  assert.match(job.log, /^without a trusted remote cache: the job is not on the overlay, where the cache host is;/m);
  assert.ok(!job.log.includes(':8586'), 'the line names the case, not the server');
});

test('where the trusted server answers, nothing changes: the job is handed no local cache, and the token goes on stdin', () => {
  for (const [env, server, token] of [
    [{ ...CONNECT, ...SLOT, ...SLOT_CACHES, ...CACHE_HOST }, 'http://127.0.0.1:8586', 'slot-trusted-token'],
    [
      { ...SERVICE_ACCOUNT, ...FORGE_RUNNER, ...CACHE_HOST },
      'http://cache.acme.internal:8586',
      'trusted-token-0123456789',
    ],
  ] as const) {
    const job = runJob(['repo', '--overlay', 'netbird'], {
      env,
      vault: { ...VAULT, ...OVERLAY_VAULT },
      cacheStatus: 200,
    });
    assert.equal(job.status, 0, job.log);
    assert.ok(!('PLX_TURBO_TRUSTED' in job.env), server);
    const [call, ...more] = asked(job);
    assert.equal(more.length, 0, 'asked once, for the whole job');
    assert.deepEqual(call?.args, ['-K', '-']);
    assert.match(call?.input ?? '', new RegExp(`^url = "${server.replaceAll('.', '\\.')}/v8/artifacts/status"$`, 'm'));
    assert.match(call?.input ?? '', new RegExp(`^header = "Authorization: Bearer ${token}"$`, 'm'));
  }
});

test('a trusted server named without its token is asked nothing and handed no local cache: turbow fails the verb', () => {
  const job = runJob(['repo'], {
    env: { ...CONNECT, ...SLOT, ...SLOT_CACHES, PLX_TURBO_TRUSTED_TOKEN: '' },
    vault: VAULT,
    cacheStatus: 200,
  });
  assert.equal(job.status, 0, job.log);
  assert.ok(!('PLX_TURBO_TRUSTED' in job.env));
  assert.deepEqual(asked(job), []);
});

test('a deploy job, and a repo job under --dry-run, ask no cache server', () => {
  const deploy = runJob(['deploy'], {
    env: { ...CONNECT, ...SLOT, ...SLOT_CACHES },
    vault: DEPLOY_VAULT,
    cacheStatus: 200,
  });
  assert.equal(deploy.status, 0, deploy.log);
  assert.deepEqual(asked(deploy), []);
  assert.ok(!('PLX_TURBO_TRUSTED' in deploy.env));
  const dry = runJob(['--dry-run', 'repo'], { env: { ...CONNECT, ...SLOT, ...SLOT_CACHES }, vault: VAULT });
  assert.equal(dry.status, 0, dry.log);
  assert.deepEqual(asked(dry), []);
  assert.deepEqual(dry.env, {});
});

/** A run of a workflow of the repo as the forge starts it: its name, its event, and the branch or tag it runs on. */
const RUN = (workflow: string, ref: string, event = 'workflow_dispatch', type = 'branch') => ({
  GITHUB_WORKFLOW: workflow,
  GITHUB_EVENT_NAME: event,
  GITHUB_REF_NAME: ref,
  GITHUB_REF_TYPE: type,
});

/** The root marker of a repo that declares two environments, so that the branches env/staging and env/production deploy. */
const DECLARES = `---
environments:
  staging:
    promotes_from: main
    auto_promote: true
  production:
    promotes_from: staging
---
`;

for (const job of ['repo', 'deploy'] as const) {
  test(`${job}: a run of on_push on a branch that deploys nowhere fails in one line naming the branch and the branches that deploy, before anything is read`, () => {
    const run = runJob([job], {
      env: { ...CONNECT, ...RUN('on_push', 'feature-x') },
      vault: VAULT,
      marker: DECLARES,
    });
    assert.equal(run.status, 1, run.log);
    assert.deepEqual(run.calls, []);
    assert.match(run.log, /on_push.*feature-x.*env\/staging and env\/production/);
    assert.equal(run.log.trim().split('\n').length, 1, run.log);
    assert.deepEqual([run.output, run.env], [{}, {}]);
  });
}

test('a branch named like a property of every object deploys nowhere either', () => {
  const run = runJob(['repo'], {
    env: { ...CONNECT, ...RUN('on_push', 'constructor') },
    vault: VAULT,
    marker: DECLARES,
  });
  assert.equal(run.status, 1, run.log);
  assert.deepEqual(run.calls, []);
  assert.match(run.log, /on_push on constructor deploys nowhere/);
});

for (const tag of ['v1', 'env/staging']) {
  test(`a run of on_push on the tag ${tag} is refused, and the message says tag`, () => {
    const run = runJob(['repo'], {
      env: { ...CONNECT, ...RUN('on_push', tag, 'workflow_dispatch', 'tag') },
      vault: VAULT,
      marker: DECLARES,
    });
    assert.equal(run.status, 1, run.log);
    assert.deepEqual(run.calls, []);
    assert.match(run.log, new RegExp(`on_push on tag ${tag} deploys nowhere`));
    assert.equal(run.log.trim().split('\n').length, 1, run.log);
  });
}

for (const [branch, event] of [
  ['env/staging', 'push'],
  ['env/production', 'push'],
  ['env/staging', 'workflow_dispatch'],
  ['env/production', 'workflow_dispatch'],
]) {
  test(`a run of on_push on ${branch} by ${event} is not refused`, () => {
    const run = runJob(['repo'], {
      env: { ...CONNECT, ...RUN('on_push', branch, event) },
      vault: VAULT,
      marker: DECLARES,
    });
    assert.equal(run.status, 0, run.log);
  });
}

test('a run of on_push on main, or on an env/ branch the repo does not declare, is refused, and the line lists the branches that deploy', () => {
  for (const branch of ['main', 'develop', 'env/preview']) {
    const run = runJob(['repo'], {
      env: { ...CONNECT, ...RUN('on_push', branch, 'push') },
      vault: VAULT,
      marker: DECLARES,
    });
    assert.equal(run.status, 1, `${branch}: ${run.log}`);
    assert.match(
      run.log,
      new RegExp(
        `on_push on ${branch.replace('/', '\\/')} deploys nowhere: this repo deploys from env/staging and env/production; run on_push there`,
      ),
    );
  }
});

test('a run of on_push in a repo that declares no environment is refused, and the line says so', () => {
  for (const marker of [undefined, '---\nrepo: shop\n---\n']) {
    const run = runJob(['repo'], { env: { ...CONNECT, ...RUN('on_push', 'main', 'push') }, vault: VAULT, marker });
    assert.equal(run.status, 1, run.log);
    assert.match(
      run.log,
      /on_push on main deploys nowhere: the repo declares no environment; declare one under `environments` in the root marker/,
    );
  }
});

test('a run of on_push in a repo whose declaration is invalid is refused with the reason', () => {
  const run = runJob(['repo'], {
    env: { ...CONNECT, ...RUN('on_push', 'env/staging', 'push') },
    vault: VAULT,
    marker: '---\nenvironments:\n  staging:\n    promotes_from: develop\n---\n',
  });
  assert.equal(run.status, 1, run.log);
  assert.match(
    run.log,
    /on_push on env\/staging deploys nowhere: the `environments` of the root marker are invalid: `staging`: `promotes_from` names `develop`/,
  );
  assert.doesNotMatch(run.log, /deploys from/);
});

for (const [workflow, event] of [
  ['on_commit', 'push'],
  ['on_pr', 'pull_request'],
]) {
  test(`a run of ${workflow} on a branch that deploys nowhere is not refused`, () => {
    const run = runJob(['repo'], { env: { ...CONNECT, ...RUN(workflow, 'feature-x', event) }, vault: VAULT });
    assert.equal(run.status, 0, run.log);
  });
}
