// plx-ci setup on a runner that has no `op`: the forge's own runners carry none. A job with a token installs the
// pinned version from 1Password's download, verified against its signature, into the job's own temporary directory,
// and reads as before; a runner that has `op` is left as it is (§ 8.4 of the project's decisions). The fakes of
// testing/job.ts stand in for the download, gpg and `op`.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { OP_SIGNING_KEY, OP_VERSION } from '../core/op.ts';
import { type Call, runJob } from '../testing/job.ts';

const KEY_REF = 'op://acme-ci/repo_web/server-actions-key';
const VAULT = { [KEY_REF]: 'a-key' };
const SERVICE_ACCOUNT = { OP_SERVICE_ACCOUNT_TOKEN: 'ops_service-account' };
/** The deploy key, in the vault the job reads. */
const DEPLOY_VAULT = {
  'op://acme-ci/deploy-ssh/private key?ssh-format=openssh':
    '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
};
const ARCH = ({ x64: 'amd64', arm64: 'arm64' } as Record<string, string>)[process.arch];
const ZIP = `https://cache.agilebits.com/dist/1P/op2/pkg/v${OP_VERSION}/op_linux_${ARCH}_v${OP_VERSION}.zip`;
const KEY = 'https://downloads.1password.com/linux/keys/1password.asc';

const tool = (calls: Call[], name: string) => calls.filter((c) => c.tool === name);
const downloads = (calls: Call[]) => tool(calls, 'curl').filter((c) => c.args.includes('--output'));
/** The vault reads and which `op` made them. */
const reads = (calls: Call[]) => tool(calls, 'op').filter((c) => c.args[0] === 'read');

test('a job with a token on a runner without op downloads the pinned version, and reads the vault with it', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    downloads(job.calls).map((c) => c.args.at(-1)),
    [ZIP, KEY],
  );
  assert.equal(job.output['server-actions-key'], 'a-key');
  const [read, ...more] = reads(job.calls);
  assert.equal(more.length, 0);
  assert.equal(read?.path, join(job.temp, 'op', 'bin', 'op'), 'the vault is read by the installed op');
  assert.deepEqual(read?.seen, { OP_SERVICE_ACCOUNT_TOKEN: 'ops_service-account' });
  assert.match(job.log, new RegExp(`^installed op ${OP_VERSION.replaceAll('.', '\\.')}`, 'm'));
});

test('everything of the install is in the job’s own temporary directory, never in the checkout', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  const paths = [
    ...downloads(job.calls).map((c) => c.args[c.args.indexOf('--output') + 1] ?? ''),
    ...tool(job.calls, 'unzip').map((c) => c.args[c.args.indexOf('-d') + 1] ?? ''),
    ...tool(job.calls, 'gpg').map((c) => c.args[c.args.indexOf('--homedir') + 1] ?? ''),
  ];
  assert.equal(paths.length, 5);
  for (const path of paths) assert.ok(path.startsWith(`${job.temp}/`), path);
});

test('the download is verified before op is run: the signature against the pinned key, in a keyring of its own', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  const gpg = tool(job.calls, 'gpg');
  assert.deepEqual(
    gpg.map((c) => c.args.find((a) => a === '--import' || a === '--verify')),
    ['--import', '--verify'],
  );
  const homes = new Set(gpg.map((c) => c.args[c.args.indexOf('--homedir') + 1]));
  assert.equal(homes.size, 1, 'one keyring, the job’s, not the runner’s');
  const verify = gpg[1]?.args ?? [];
  assert.deepEqual(verify.slice(-2), [join(job.temp, 'op', 'bin', 'op.sig'), join(job.temp, 'op', 'bin', 'op')]);
  const order = job.calls.map((c) => `${c.tool}${c.args[0] === 'read' ? ' read' : ''}`);
  assert.ok(order.indexOf('gpg') < order.indexOf('op read'), order.join(', '));
  assert.ok(
    job.calls.findIndex((c) => c.tool === 'gpg' && c.args.includes('--verify')) <
      job.calls.findIndex((c) => c.path.startsWith(job.temp)),
    'nothing the download holds is run before it is verified',
  );
});

test('a signature that does not verify fails the job in one line, and the vault is never read', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true, gpgSigner: false });
  assert.equal(job.status, 1, job.log);
  assert.match(job.log, new RegExp(`op ${OP_VERSION.replaceAll('.', '\\.')} .*not .*signature`));
  assert.deepEqual(reads(job.calls), []);
  assert.deepEqual(job.output, {});
});

test('a signature made by another key than 1Password’s fails the job, whichever key the download offers', () => {
  const job = runJob(['repo'], {
    env: SERVICE_ACCOUNT,
    vault: VAULT,
    noOp: true,
    gpgSigner: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01',
  });
  assert.equal(job.status, 1, job.log);
  assert.match(job.log, /ABCDEF0123456789ABCDEF0123456789ABCDEF01/);
  assert.ok(job.log.includes(OP_SIGNING_KEY), 'it names the key it expected');
  assert.deepEqual(reads(job.calls), []);
});

test('an op that is not the version it was downloaded as fails the job', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true, opVersion: '2.0.1' });
  assert.equal(job.status, 1, job.log);
  assert.match(
    job.log,
    new RegExp(`2\\.0\\.1.*${OP_VERSION.replaceAll('.', '\\.')}|${OP_VERSION.replaceAll('.', '\\.')}.*2\\.0\\.1`),
  );
  assert.deepEqual(reads(job.calls), []);
});

test('a runner that has op is left as it is: nothing is downloaded, and the vault is read with its op', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT });
  assert.equal(job.status, 0, job.log);
  for (const name of ['curl', 'unzip', 'gpg']) assert.deepEqual(tool(job.calls, name), [], name);
  assert.ok(!/installed op/.test(job.log));
  const [read] = reads(job.calls);
  assert.equal(dirname(read?.path ?? ''), dirname(tool(job.calls, 'op')[0]?.path ?? ''));
  assert.ok(!(read?.path ?? '').startsWith(job.temp));
});

test('a deploy job installs op the same way, reads the deploy key with it, and puts it on the PATH for the playbook that reads the secrets', () => {
  const job = runJob(['deploy'], { env: SERVICE_ACCOUNT, vault: DEPLOY_VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(
    downloads(job.calls).map((c) => c.args.at(-1)),
    [ZIP, KEY],
  );
  const [read, ...more] = reads(job.calls);
  assert.equal(more.length, 0);
  assert.equal(read?.path, join(job.temp, 'op', 'bin', 'op'), 'the deploy key is read by the installed op');
  assert.deepEqual(job.path, [join(job.temp, 'op', 'bin')]);
});

test('a deploy job on a runner that has op downloads nothing and changes no PATH', () => {
  const job = runJob(['deploy'], { env: SERVICE_ACCOUNT, vault: DEPLOY_VAULT });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(downloads(job.calls), []);
  assert.deepEqual(job.path, []);
});

test('a job without a token installs nothing, whether or not the runner has op', () => {
  const job = runJob(['repo'], { env: { GITHUB_WORKFLOW: 'on_pr' }, vault: VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  assert.deepEqual(downloads(job.calls), []);
  assert.deepEqual(tool(job.calls, 'op'), []);
});

test('under --dry-run nothing is downloaded or written', () => {
  const job = runJob(['--dry-run', 'repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true });
  assert.deepEqual(downloads(job.calls), []);
  assert.deepEqual(tool(job.calls, 'unzip'), []);
  assert.deepEqual(tool(job.calls, 'gpg'), []);
  assert.match(job.log, /\[dry-run\].*op/);
});

test('the version is stated once in the code, and the environment image’s pin is the same', () => {
  const image = readFileSync(
    join(import.meta.dirname, '../../../../ansible/ci/roles/actions_runners/files/ci-runner/mise.toml'),
    'utf8',
  );
  assert.match(image, new RegExp(`^"aqua:1password/cli" = "${OP_VERSION.replaceAll('.', '\\.')}"$`, 'm'));
});

/** What a tampered download can hold besides `op` and `op.sig`: a gpg configuration naming a program for the agent, and a file that climbs out. */
const PLANTED = ['gnupg/gpg.conf', 'gpg.conf', '../../evil', 'agent'];

test('only op and op.sig are taken from the zip, into a directory that holds nothing else', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true, zipExtra: PLANTED });
  assert.equal(job.status, 0, job.log);
  const [unzip] = tool(job.calls, 'unzip');
  const into = unzip?.args[unzip.args.indexOf('-d') + 1] ?? '';
  assert.deepEqual(unzip?.args.slice(unzip.args.indexOf('-d') - 2, unzip.args.indexOf('-d')), ['op', 'op.sig']);
  assert.deepEqual(readdirSync(into).sort(), ['op', 'op.sig']);
  const keyring = tool(job.calls, 'gpg')[0]?.args[tool(job.calls, 'gpg')[0]?.args.indexOf('--homedir') + 1] ?? '';
  assert.ok(
    !keyring.startsWith(`${into}/`) && !into.startsWith(`${keyring}/`) && keyring !== into,
    'the keyring is elsewhere',
  );
  assert.deepEqual(readdirSync(keyring), [], 'nothing of the zip is in the keyring');
  for (const planted of ['gpg.conf', 'agent', 'evil'])
    assert.ok(!existsSync(join(job.temp, 'op', planted)) && !existsSync(join(job.temp, planted)), planted);
});

test('the key is imported before anything is unzipped, and gpg takes no configuration and starts no agent of its own', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  const order = job.calls.map((c) =>
    c.tool === 'gpg' ? `gpg ${c.args.find((a) => a === '--import' || a === '--verify')}` : c.tool,
  );
  assert.ok(order.indexOf('gpg --import') < order.indexOf('unzip'), order.join(', '));
  assert.ok(order.indexOf('unzip') < order.indexOf('gpg --verify'), order.join(', '));
  for (const gpg of tool(job.calls, 'gpg')) {
    assert.equal(gpg.args[0], '--no-options', 'which gpg reads before it reads any file');
    assert.ok(gpg.args.includes('--no-autostart'), gpg.args.join(' '));
  }
});

test('the downloads are over https alone, and tried again', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  for (const curl of downloads(job.calls)) {
    assert.ok(curl.args.join(' ').includes('--proto =https'), curl.args.join(' '));
    assert.ok(curl.args.includes('--retry'), curl.args.join(' '));
  }
});

test('nothing the install starts, and nothing the installed op is asked, sees the vault’s credentials', () => {
  const job = runJob(['repo'], { env: { ...SERVICE_ACCOUNT, OP_CONNECT_HOST: 'h' }, vault: VAULT, noOp: true });
  assert.equal(job.status, 0, job.log);
  const started = job.calls.filter(
    (c) => ['curl', 'unzip', 'gpg'].includes(c.tool) || (c.tool === 'op' && c.args[0] === '--version'),
  );
  assert.ok(started.length >= 7, 'the probe, the downloads, gpg, unzip and the installed op');
  for (const call of started)
    assert.deepEqual(
      Object.keys(call.seen).filter((k) => k.startsWith('OP_')),
      [],
      `${call.tool} ${call.args.join(' ')}`,
    );
});

test('the primary key must be the pinned one, whichever subkey signs', () => {
  const OTHER = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';
  const wrongPrimary = runJob(['repo'], {
    env: SERVICE_ACCOUNT,
    vault: VAULT,
    noOp: true,
    gpgSigner: OTHER,
    gpgSubkey: OP_SIGNING_KEY,
  });
  assert.equal(wrongPrimary.status, 1, wrongPrimary.log);
  assert.deepEqual(reads(wrongPrimary.calls), []);
  const subkey = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true, gpgSubkey: OTHER });
  assert.equal(subkey.status, 0, subkey.log);
});

test('a verification that exits 0 and names no signature fails the job', () => {
  const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true, gpgSilent: true });
  assert.equal(job.status, 1, job.log);
  assert.deepEqual(reads(job.calls), []);
});

test('a runner without unzip or gpg or curl fails the job in one line that names the tool', () => {
  for (const missing of ['unzip', 'gpg', 'curl']) {
    const job = runJob(['repo'], { env: SERVICE_ACCOUNT, vault: VAULT, noOp: true, without: [missing] });
    assert.equal(job.status, 1, `${missing}\n${job.log}`);
    assert.match(job.log, new RegExp(`cannot install op: .*${missing}.* not on this runner`), missing);
    assert.deepEqual(reads(job.calls), []);
  }
});
