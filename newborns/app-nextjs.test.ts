// A newborn app of the Next.js template passes its repo's own `verify`: the
// repo is a newborn of the Turborepo template with updates beside it, an app
// of each profile is created inside it by `plx new`, taking the tenant from
// the repo's marker.
// An app created where no repo's marker gives a tenant is refused. Each app's
// compose file refuses an unset loopback port and publishes a set one
// (PLX-App/LoopbackPort), which needs docker compose.
// An app's `build`, run by the repo's verb, leaves one directory that serves
// the whole app wherever it lies, started as the standalone server, and is
// what the build task's cache holds.
import assert from 'node:assert/strict';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { born, close, freePort, open, plxNew, put, sh, start, tryRun, verify } from './helpers.ts';

let here = '';
let repo = '';
const PROFILES = ['stateless', 'stateful'];

/**
 * The platform as mise's `{{ os() }}-{{ arch() }}` gives it, for a build's
 * environment: the repo template's `mise.toml` does not set it yet, so the
 * tests do, with the value it will set.
 */
const PLATFORM = { PLX_PLATFORM: `${process.platform === 'darwin' ? 'macos' : process.platform}-${process.arch}` };

/** A one-pixel PNG, for the app's public/ and its image optimiser. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** The directory an app's build leaves. */
const output = (app: string) => join(repo, 'apps', app, '.next', 'standalone');

before(async () => {
  here = await open('app-nextjs');
  repo = await born(join(here, 'acme'), ['repo-turbo', 'updates'], { tenant: 'acme' });
  for (const profile of PROFILES)
    await born(join(repo, 'apps', profile), ['app-nextjs'], { name: `@acme/${profile}`, profile });
  put(join(repo, 'apps', 'stateless'), { 'public/pixel.png': PIXEL });
  await sh('mise', ['exec', '--', 'pnpm', 'install'], repo);
  // Tracked, as in a checkout: Turbo hashes what git tracks, and an untracked app's build output with it.
  await sh('git', ['add', '-A'], repo);
});
after(close);

test('an app rendered where no repo gives a tenant is refused, naming it', async () => {
  const ran = await plxNew(join(here, 'orphan', 'apps', 'orphan'), ['app-nextjs'], { name: '@acme/orphan' });
  assert.equal(ran.ok, false);
  assert.match(ran.output, /tenant/);
});

const docker = (await tryRun('docker', ['compose', 'version'], tmpdir())).ok;

for (const profile of PROFILES) {
  test(`the compose file of a ${profile} app refuses an unset loopback port and publishes a set one`, {
    skip: !docker && 'docker compose is not available',
  }, async () => {
    const dir = join(repo, 'apps', profile, 'docker');
    const env = { PLEXUS_DEPLOYMENT_IMAGE: 'newborn' };
    const unset = await tryRun('env', ['-u', 'PLEXUS_LOOPBACK_PORT', 'docker', 'compose', 'config'], dir, env);
    assert.equal(unset.ok, false);
    assert.match(unset.output, /required variable PLEXUS_LOOPBACK_PORT/);
    await sh('docker', ['compose', 'config', '--quiet'], dir, { ...env, PLEXUS_LOOPBACK_PORT: '3011' });
  });
}

test('an app builds into one directory that serves all of it, its static files and public/ included, wherever it lies', async () => {
  await sh('mise', ['run', 'build', 'stateless'], repo, PLATFORM);
  const moved = join(here, 'moved');
  cpSync(output('stateless'), moved, { recursive: true, verbatimSymlinks: true });
  const port = await freePort();
  const url = (path: string) => `http://127.0.0.1:${port}${path}`;
  const server = await start(
    process.execPath,
    [join(moved, 'apps', 'stateless', 'server.js')],
    here,
    { PORT: String(port), HOSTNAME: '127.0.0.1' },
    async () => (await fetch(url('/healthz'))).ok,
  );
  try {
    const page = await fetch(url('/'));
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<h1>@acme\/stateless<\/h1>/);
    const asset = /\/_next\/static\/[^"]+\.js/.exec(html)?.[0];
    assert.ok(asset, html);
    assert.equal((await fetch(url(asset))).status, 200, asset);
    assert.equal((await fetch(url('/pixel.png'))).status, 200);
    const image = await fetch(url('/_next/image?url=%2Fpixel.png&w=64&q=75'), { headers: { accept: 'image/webp' } });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/webp');
  } finally {
    await server.stop();
    rmSync(moved, { recursive: true, force: true });
  }
});

test('that directory is all the build leaves: a cache hit restores it whole', async () => {
  const dotNext = join(repo, 'apps', 'stateless', '.next');
  await sh('mise', ['run', 'build', 'stateless'], repo, PLATFORM);
  rmSync(dotNext, { recursive: true, force: true });
  assert.match(await sh('mise', ['run', 'build', 'stateless'], repo, PLATFORM), /cache hit/);
  assert.deepEqual(readdirSync(dotNext), ['standalone']);
  const app = join(output('stateless'), 'apps', 'stateless');
  for (const path of ['server.js', 'package.json', '.next/BUILD_ID', '.next/static', 'public/pixel.png'])
    assert.ok(existsSync(join(app, path)), path);
});

/** Turbo's hash of each task of an app, by task name, from a dry run in mise's environment with the platform given. */
async function hashes(app: string, platform: string): Promise<Record<string, string>> {
  const dry = `mise exec -- env PLX_PLATFORM=${platform} turbo run build check test --filter=@acme/${app} --dry=json`;
  const plan = JSON.parse(await sh('sh', ['-c', `${dry} 2>/dev/null`], repo));
  return Object.fromEntries(plan.tasks.map((task: { task: string; hash: string }) => [task.task, task.hash]));
}

test("the platform is in the hash of an app's build, and not in its check's", async () => {
  const linux = await hashes('stateless', 'linux-x64');
  const mac = await hashes('stateless', 'macos-arm64');
  assert.notEqual(linux.build, mac.build);
  assert.equal(linux.check, mac.check);
});

test("the build ID is the hash of the app's build, and a build outside Turbo or without the platform fails", async () => {
  await sh('mise', ['run', 'build', 'stateless'], repo, PLATFORM);
  const { build } = await hashes('stateless', PLATFORM.PLX_PLATFORM);
  assert.equal(readFileSync(join(output('stateless'), 'apps', 'stateless', '.next', 'BUILD_ID'), 'utf8'), build);
  const outside = await tryRun(
    'mise',
    ['exec', '--', 'pnpm', '--filter', '@acme/stateless', 'run', 'build'],
    repo,
    PLATFORM,
  );
  assert.equal(outside.ok, false, outside.output);
  assert.match(outside.output, /TURBO_HASH= PLX_PLATFORM=\S/);
  const bare = ['exec', '--', 'env', '-u', 'PLX_PLATFORM', 'turbo', 'run', 'build', '--filter=@acme/stateless'];
  const unplatformed = await tryRun('mise', bare, repo);
  assert.equal(unplatformed.ok, false, unplatformed.output);
  assert.match(unplatformed.output, /TURBO_HASH=[0-9a-f]{16} PLX_PLATFORM=$/m);
});

test('the build does not type-check, so a hit and a miss of one hash agree, and check does', async () => {
  const typo = join(repo, 'apps', 'stateless', 'src', 'typo.test.ts');
  put(repo, { 'apps/stateless/src/typo.test.ts': "export const n: number = 'not a number';\n" });
  await sh('git', ['add', '-A'], repo);
  try {
    assert.match(await sh('mise', ['run', 'build', 'stateless'], repo, PLATFORM), /cache miss/);
    rmSync(join(repo, 'apps', 'stateless', '.next'), { recursive: true, force: true });
    assert.match(await sh('mise', ['run', 'build', 'stateless'], repo, PLATFORM), /cache hit/);
    const check = await tryRun('mise', ['run', 'check', 'stateless'], repo);
    assert.equal(check.ok, false, check.output);
    assert.match(check.output, /typo\.test\.ts.*TS2322/);
  } finally {
    rmSync(typo, { force: true });
    await sh('git', ['add', '-A'], repo);
  }
});

test("an app's tests run by the repo's verb, and pass while it has none", async () => {
  for (const profile of PROFILES)
    assert.match(await sh('mise', ['run', 'test', profile], repo, PLATFORM), new RegExp(`@acme/${profile}:test`));
});

test('the repo around the apps passes its own verify', async () => {
  // The lockfile predates the apps, and under CI=true the check's frozen install refuses it.
  await sh('mise', ['exec', '--', 'pnpm', 'install', '--lockfile-only'], repo);
  await verify(repo, 'acme', PLATFORM);
});
