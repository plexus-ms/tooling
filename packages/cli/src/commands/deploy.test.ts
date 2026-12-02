import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { UsageError } from '@plexus-ms/lib';
import { buildProgram } from '../program.ts';

const SHA = 'c0ffee0123456789abcdef0123456789abcdef01';
const COMPOSE = [
  'services:',
  '  web:',
  '    image: ${PLEXUS_DEPLOYMENT_IMAGE:?set}',
  '    healthcheck:',
  '      test: [CMD, "true"]',
  '      start_period: 60s',
  '      start_interval: 1s',
  '',
].join('\n');
const record = (target: string | undefined, ...apps: string[]) =>
  `${target ? `plexus_deploy_target: ${target}\n` : ''}plexus_apps:\n${apps.map((a) => `  - name: ${a}\n    environment: staging\n`).join('')}`;

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'plx-deploy-cmd-')));
afterEach(() => {
  process.exitCode = undefined;
});

/** A checkout with the apps api, docs and web, and an inventory: web and api have a record, docs none, api no target. */
function fixture(): string {
  const root = mkdtempSync(join(scratch, 'case-'));
  for (const app of ['api', 'docs', 'web']) {
    mkdirSync(join(root, 'repo/apps', app, 'docker'), { recursive: true });
    writeFileSync(join(root, 'repo/apps', app, 'docker/compose.yaml'), COMPOSE);
  }
  mkdirSync(join(root, 'inv/host_vars'), { recursive: true });
  writeFileSync(join(root, 'inv/host_vars/a.yml'), record('ssh://deploy@a', 'web'));
  writeFileSync(join(root, 'inv/host_vars/b.yml'), record(undefined, 'api'));
  return root;
}

/** What the last `plx` wrote, whether it ended or threw. */
const wrote = { out: '', err: '' };

/** Run `plx <args>` with the environment given; what it wrote to stderr. */
async function plx(args: string[], env: Record<string, string> = {}): Promise<string> {
  wrote.out = '';
  wrote.err = '';
  const { write: writeOut } = process.stdout;
  const { write: writeErr } = process.stderr;
  const saved = { ...process.env };
  // The runner reports through stdout, so what is written there is kept and passed on.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
    wrote.out += chunk;
    return writeOut.call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    wrote.err += chunk;
    return true;
  }) as typeof process.stderr.write;
  for (const name of ['IMAGE_PREFIX', 'GITHUB_REPOSITORY', 'GITHUB_EVENT_NAME', 'GITHUB_REF_NAME'])
    delete process.env[name];
  Object.assign(process.env, { IMAGE_PREFIX: 'ghcr.io/acme', ...env });
  try {
    await buildProgram().parseAsync(args, { from: 'user' });
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
  return wrote.err;
}

test('plx deploy --environment deploys every app of the checkout that has a record, the commit’s image, one block each', async () => {
  const root = fixture();
  const err = await plx([
    '-n',
    'deploy',
    '--environment',
    'staging',
    '--inventory',
    join(root, 'inv'),
    '--commit',
    SHA,
    '-C',
    join(root, 'repo'),
  ]);
  assert.match(err, /^── web → ssh:\/\/deploy@a ──$/m);
  assert.match(err, new RegExp(`→ deploying ghcr.io/acme/web:${SHA}`));
  assert.match(err, /^docs has no record in staging; nothing to deploy$/m);
  const last = err.trim().split('\n').slice(-2);
  assert.match(last[0] ?? '', /^✗ api has a record in staging in .*b\.yml, which names no plexus_deploy_target$/);
  assert.equal(last[1], `✓ web: ghcr.io/acme/web:${SHA}`);
  assert.equal(process.exitCode, 1, 'one app failed');
});

test('without --environment the environment follows the branch; where it follows none, the verb says so', async () => {
  const root = fixture();
  const args = ['-n', 'deploy', '--inventory', join(root, 'inv'), '--commit', SHA, '-C', join(root, 'repo')];
  const err = await plx(args, { GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'develop' });
  assert.match(err, /→ deploying ghcr.io\/acme\/web:/);
  assert.match(err, /dir: {5}\/opt\/stacks\/web-staging$/m);
  await assert.rejects(plx(args, { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF_NAME: '3/merge' }), UsageError);
});

test('the image prefix is IMAGE_PREFIX, else ghcr.io/<owner>; with neither the verb says so', async () => {
  const root = fixture();
  const args = [
    '-n',
    'deploy',
    '-e',
    'staging',
    '--inventory',
    join(root, 'inv'),
    '--commit',
    SHA,
    '-C',
    join(root, 'repo'),
  ];
  assert.match(await plx(args, { IMAGE_PREFIX: '', GITHUB_REPOSITORY: 'Acme/shop' }), /deploying ghcr.io\/acme\/web:/);
  await assert.rejects(plx(args, { IMAGE_PREFIX: '' }), UsageError);
});

/** The arguments of a repo-form run in the fixture, with more. */
const everyApp = (root: string, ...more: string[]) => [
  '-n',
  'deploy',
  '-e',
  'staging',
  '--inventory',
  join(root, 'inv'),
  '-C',
  join(root, 'repo'),
  ...more,
];
const refuses = (run: Promise<string>, message: RegExp) =>
  assert.rejects(run, (e: unknown) => e instanceof UsageError && message.test(e.message));

test('a host without an app is a usage error that says both or neither, where the app exists', async () => {
  const root = fixture();
  await refuses(
    plx(['-n', 'deploy', 'deploy@h', '-e', 'staging', '--inventory', join(root, 'inv'), '-C', join(root, 'repo')]),
    /both the host and the app, or neither/,
  );
});

test('every app needs an inventory', async () => {
  const root = fixture();
  await refuses(plx(['-n', 'deploy', '-e', 'staging', '-C', join(root, 'repo')]), /needs --inventory/);
});

test('a flag of the one-app form given to the repo form is refused by the name it was typed with; an empty value is absent', async () => {
  const root = fixture();
  for (const flag of ['--image', '--display-version', '--commit-sha', '--app-dir', '--source']) {
    await refuses(plx(everyApp(root, flag, 'x')), new RegExp(`takes no ${flag}\\b`));
    assert.equal(wrote.err, '', 'nothing was deployed');
  }
  await plx(everyApp(root, '--image', '', '--commit', SHA));
  assert.match(wrote.err, /^── web → /m);
});

test('a --commit that is not a full hash is one usage error naming it, before any app is deployed', async () => {
  const root = fixture();
  await refuses(plx(everyApp(root, '--commit', 'abc1234')), /--commit.*full/);
  assert.equal(wrote.err, '');
  await plx(everyApp(root, '--commit', SHA));
  assert.match(wrote.err, /^── web → /m);
});

test('--inventory and --commit belong to the form for a whole repo, and the form for one app refuses them', async () => {
  const root = fixture();
  const one = ['-n', 'deploy', 'deploy@h', 'web', '--image', 'ghcr.io/acme/web:x', '-C', join(root, 'repo')];
  await refuses(plx([...one, '--inventory', join(root, 'inv')]), /--inventory.*whole repo/);
  await refuses(plx([...one, '--commit', SHA]), /--commit.*whole repo/);
  assert.equal(wrote.err, '');
});

test('in the human mode the repo form prints no result on stdout, and with --json the result', async () => {
  const root = fixture();
  await plx(everyApp(root, '--commit', SHA));
  assert.doesNotMatch(wrote.out, /"ok":/);
  await plx(['--json', ...everyApp(root, '--commit', SHA)]);
  assert.match(wrote.out, /"ok": true/);
});

test('the form for one app, host and app and image, behaves as before', async () => {
  const root = fixture();
  const err = await plx(['-n', 'deploy', 'deploy@h', 'web', '--image', 'ghcr.io/acme/web:x', '-C', join(root, 'repo')]);
  assert.match(err, /→ deploying ghcr.io\/acme\/web:x/);
  assert.match(err, /dir: {5}\/opt\/stacks\/web$/m);
  assert.doesNotMatch(err, /^── /m);
  assert.equal(process.exitCode, undefined);
});

test.after(() => rmSync(scratch, { recursive: true, force: true }));
