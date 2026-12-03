// plx-ci setup in a job that pushes to its own repo as the tenant's GitHub App: the job that commits the changeset a
// bump owes (`changeset`) and the job that takes a version (`update`). The App's token is minted for the job's repo
// with the permissions the job needs, from the App's credentials on the forge, or without them from the vault.
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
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
] as const) {
  test(`${job === 'update' ? 'an' : 'a'} ${job} job is handed a token of the tenant’s App for its own repo, with ${Object.keys(permissions).join(', ')} write, from the forge’s credentials`, () => {
    const run = runJob([job], { env: FORGE_APP });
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
