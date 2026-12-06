// A newborn app of the Next.js template passes its repo's own `test`: the
// repo is a newborn of the Turborepo template with updates beside it, two apps
// are created inside it by `plx new`, one of which carries its stack's
// migration, and a stack of each profile runs one of them, at stacks/<app>/,
// taking the tenant from the repo's marker.
// A stack created where no repo's marker gives a tenant is refused. Each
// stack's compose file, in a directory as the host lays it out, refuses an
// unset loopback port and publishes a set one (PLX-Stack/LoopbackPort), which
// needs docker compose.
// An app's `build`, run by the repo's verb, leaves one directory that serves
// the whole app wherever it lies, started as the standalone server, and is
// what the build task's cache holds; the server-actions key a job sets reaches
// the build through Turbo and lies in that directory. The image built with the
// app's Dockerfile from the app's directory holds that directory and nothing
// else, and becomes healthy under its stack's compose file, a stateful stack
// migrated first from what the directory holds; that needs docker.
// The repo's `publish` pushes every app's image to a registry on loopback under
// build-<hash>, build-<hash>-<version> and the commit, and after a commit that
// changes no input of the builds only adds the new commit's tag to each; that
// needs docker too.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  born,
  bornStacks,
  close,
  freePort,
  git,
  open,
  pass,
  plxNew,
  put,
  relock,
  STACK_FILE_ENVIRONMENTS,
  sh,
  start,
  tryRun,
} from './helpers.ts';

let here = '';
let repo = '';
const PROFILES = ['stateless', 'stateful'] as const;

/** A one-pixel PNG, for the app's public/ and its image optimiser. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** The directory an app's build leaves. */
const output = (app: string) => join(repo, 'apps', app, '.next', 'standalone');

before(async () => {
  here = await open('app-nextjs');
  repo = await born(join(here, 'acme'), ['repo-turbo', 'updates'], {
    tenant: 'acme',
    environments: STACK_FILE_ENVIRONMENTS,
  });
  for (const profile of PROFILES)
    await born(join(repo, 'apps', profile), ['app-nextjs'], {
      name: `@acme/${profile}`,
      migrates: String(profile === 'stateful'),
    });
  await bornStacks(repo, Object.fromEntries(PROFILES.map((profile) => [profile, { profile, apps: [profile] }])));
  // The stateful app has no public/ until its image test, so that a build without one is shown too.
  put(join(repo, 'apps', 'stateless'), { 'public/pixel.png': PIXEL });
  await relock(repo);
  await sh('mise', ['exec', '--', 'pnpm', 'install'], repo);
  // Tracked, as in a checkout: Turbo hashes what git tracks, and an untracked app's build output with it.
  await sh('git', ['add', '-A'], repo);
});
after(close);

test('a stack rendered where no repo gives a tenant is refused, naming it', async () => {
  const ran = await plxNew(join(here, 'orphan', 'stack'), ['stack'], { apps: 'orphan' });
  assert.equal(ran.ok, false);
  assert.match(ran.output, /tenant/);
});

const docker = (await tryRun('docker', ['compose', 'version'], tmpdir())).ok;

/** A directory as the host lays out an environment of the stack `name`: its compose file, and the `.env` the platform writes, empty. */
function environmentOf(name: string, id: string): string {
  const dir = join(here, `environment-${name}-${id}`);
  put(dir, { 'compose.yaml': readFileSync(join(repo, 'stacks', name, 'compose.yaml'), 'utf8'), '.env': '' });
  return dir;
}

for (const profile of PROFILES) {
  test(`the compose file of a ${profile} stack refuses an unset loopback port and publishes a set one`, {
    skip: !docker && 'docker compose is not available',
  }, async () => {
    const dir = environmentOf(profile, 'config');
    const env = { PLEXUS_TAG: 'newborn' };
    const unset = await tryRun('env', ['-u', 'PLEXUS_LOOPBACK_PORT', 'docker', 'compose', 'config'], dir, env);
    assert.equal(unset.ok, false);
    assert.match(unset.output, /required variable PLEXUS_LOOPBACK_PORT/);
    await sh('docker', ['compose', 'config', '--quiet'], dir, { ...env, PLEXUS_LOOPBACK_PORT: '3011' });
  });
}

test('an app builds into one directory that serves all of it, its static files and public/ included, wherever it lies', async () => {
  await sh('mise', ['run', 'build', 'stateless'], repo);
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
  await sh('mise', ['run', 'build', 'stateless'], repo);
  rmSync(dotNext, { recursive: true, force: true });
  assert.match(await sh('mise', ['run', 'build', 'stateless'], repo), /cache hit/);
  assert.deepEqual(readdirSync(dotNext), ['standalone']);
  const app = join(output('stateless'), 'apps', 'stateless');
  for (const path of ['server.js', 'package.json', '.next/BUILD_ID', '.next/static', 'public/pixel.png'])
    assert.ok(existsSync(join(app, path)), path);
});

/** Turbo's hash of each task of an app, by task name, from a dry run in mise's environment, with another platform where one is given. */
async function hashes(app: string, platform?: string): Promise<Record<string, string>> {
  const dry = `mise exec -- env ${platform ? `PLX_PLATFORM=${platform}` : ''} turbo run build check test --filter=@acme/${app} --dry=json`;
  const plan = JSON.parse(await sh('sh', ['-c', `${dry} 2>/dev/null`], repo));
  return Object.fromEntries(plan.tasks.map((task: { task: string; hash: string }) => [task.task, task.hash]));
}

test("the platform is in the hash of an app's build, and not in its check's", async () => {
  const linux = await hashes('stateless', 'linux-x64');
  const mac = await hashes('stateless', 'macos-arm64');
  assert.notEqual(linux.build, mac.build);
  assert.equal(linux.check, mac.check);
});

test("the app's build adds the platform to what the root declares for build, and keeps its env, inputs and dependsOn", async () => {
  // Turbo reads the comment lines of the root's turbo.json, JSON does not.
  const text = readFileSync(join(repo, 'turbo.json'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const declared = JSON.parse(text).tasks.build;
  const dry = 'mise exec -- turbo run build --filter=@acme/stateless --dry=json 2>/dev/null';
  const [resolved] = JSON.parse(await sh('sh', ['-c', dry], repo)).tasks;
  assert.deepEqual(resolved.resolvedTaskDefinition.dependsOn, declared.dependsOn);
  assert.deepEqual(resolved.resolvedTaskDefinition.env.sort(), [...(declared.env ?? []), 'PLX_PLATFORM'].sort());
  const { build } = await hashes('stateless');
  assert.notEqual((await hashes('stateless', 'none-none')).build, build);
  // The root's inputs leave test files out of the build; a source file is in.
  const app = join(repo, 'apps', 'stateless', 'src');
  try {
    put(app, { 'kept.test.ts': 'export {};\n' });
    await sh('git', ['add', '-A'], repo);
    assert.equal((await hashes('stateless')).build, build);
    put(app, { 'kept.ts': 'export {};\n' });
    await sh('git', ['add', '-A'], repo);
    assert.notEqual((await hashes('stateless')).build, build);
  } finally {
    for (const file of ['kept.test.ts', 'kept.ts']) rmSync(join(app, file), { force: true });
    await sh('git', ['add', '-A'], repo);
  }
});

test("the build ID is the hash of the app's build, and a build outside Turbo or without the platform fails", async () => {
  await sh('mise', ['run', 'build', 'stateless'], repo);
  const { build } = await hashes('stateless');
  assert.equal(readFileSync(join(output('stateless'), 'apps', 'stateless', '.next', 'BUILD_ID'), 'utf8'), build);
  const outside = await tryRun('mise', ['exec', '--', 'pnpm', '--filter', '@acme/stateless', 'run', 'build'], repo);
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
    // A test file is no input of the build, so the hash is the one built before, and the miss is forced.
    assert.match(await sh('mise', ['run', 'build', 'stateless'], repo), /cache hit/);
    const miss = ['exec', '--', 'turbo', 'run', 'build', '--filter=@acme/stateless', '--force'];
    assert.match(await sh('mise', miss, repo), /cache bypass/);
    const check = await tryRun('mise', ['run', 'check', 'stateless'], repo);
    assert.equal(check.ok, false, check.output);
    assert.match(check.output, /typo\.test\.ts.*TS2322/);
  } finally {
    rmSync(typo, { force: true });
    await sh('git', ['add', '-A'], repo);
  }
});

test("the job's server-actions key reaches the app's build through Turbo, and lies in the build output", async () => {
  // Turbo hands the build NEXT_* by a list of its own, which no task of the repo names; without the key Next makes
  // one per build. The key is no input of the hash, so the build is forced past the cache.
  const key = randomBytes(32).toString('base64');
  const force = ['exec', '--', './turbow', 'trusted', 'run', 'build', '--filter=@acme/stateless', '--force'];
  assert.match(await sh('mise', force, repo, { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: key }), /cache bypass/);
  const manifest = join(output('stateless'), 'apps', 'stateless', '.next', 'server', 'server-reference-manifest.json');
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).encryptionKey, key);
});

test("an app's tests run by the repo's verb, and pass while it has none", async () => {
  for (const profile of PROFILES)
    assert.match(await sh('mise', ['run', 'test', profile], repo), new RegExp(`@acme/${profile}:test`));
});

/** Every path below `dir`, sorted, as Node lists it: the same call inside an image and outside. */
const LIST = "console.log(JSON.stringify(require('fs').readdirSync(process.argv[1], { recursive: true }).sort()))";

for (const profile of PROFILES) {
  test(`the image of a ${profile} app holds the directory and nothing else, and becomes healthy under its stack's compose file`, async () => {
    const app = join(repo, 'apps', profile);
    if (profile === 'stateful') {
      // What the migrate service runs is put into the directory by the build, here a file Next traces in.
      const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
      manifest.scripts.migrate = 'node migrate.mjs';
      const config = readFileSync(join(app, 'next.config.ts'), 'utf8').replace(
        "output: 'standalone',",
        "output: 'standalone',\n  outputFileTracingIncludes: { '/*': ['./migrate.mjs'] },",
      );
      put(app, {
        'package.json': manifest,
        'next.config.ts': config,
        'migrate.mjs': "console.log('migrated in', process.cwd());\n",
        'public/pixel.png': PIXEL,
      });
      await sh('git', ['add', '-A'], repo);
    }
    await sh('mise', ['run', 'build', profile], repo);
    const id = randomBytes(4).toString('hex');
    const tag = `plx-newborn-${profile}:${id}`;
    // Limits for every container, on a machine others share; the build runs nothing and needs none.
    const limits = { cpus: 4, mem_limit: '6g', pids_limit: 1000 };
    // As the Dockerfile's header says: the app's directory is the context, of which .dockerignore lets in the output.
    const dockerfile = join(app, 'Dockerfile');
    await sh('docker', ['build', '--build-arg', `APP=${profile}`, '-f', dockerfile, '-t', tag, app], repo);
    try {
      const config = JSON.parse(await sh('docker', ['image', 'inspect', '--format', '{{json .Config}}', tag], here));
      assert.equal(config.User, 'node');
      assert.deepEqual(Object.keys(config.ExposedPorts ?? {}), ['3000/tcp']);
      assert.ok(config.Env.includes('NODE_ENV=production'), config.Env.join(' '));
      const run = ['run', '--rm', '--cpus', '4', '--memory', '6g', '--pids-limit', '1000', '--entrypoint', 'node'];
      const held = JSON.parse(
        (await sh('docker', [...run, tag, '-e', LIST, '/repo'], here)).trim().split('\n').at(-1) ?? '',
      );
      const local = JSON.parse((await sh(process.execPath, ['-e', LIST, output(profile)], here)).trim());
      assert.deepEqual(held, local);
      assert.deepEqual(
        held.filter((path: string) => !path.split('/').includes('node_modules') && /(?<!\.d)\.[mc]?tsx?$/.test(path)),
        [],
      );
      assert.ok(!held.includes(`apps/${profile}/src`));
      put(here, {
        [`limits-${id}.yaml`]: { services: { [profile]: limits, ...(profile === 'stateful' && { migrate: limits }) } },
      });
      // The stack names the app's image in the registry, under the tag the deploy sets.
      const named = `ghcr.io/acme/${profile}:plx-newborn-${id}`;
      await sh('docker', ['tag', tag, named], here);
      const compose = ['compose', '-p', `plx-newborn-${id}`, '-f', join(environmentOf(profile, id), 'compose.yaml')];
      compose.push('-f', join(here, `limits-${id}.yaml`));
      const port = await freePort();
      const env = { PLEXUS_TAG: `plx-newborn-${id}`, PLEXUS_LOOPBACK_PORT: String(port) };
      try {
        if (profile === 'stateful')
          assert.match(
            await sh('docker', [...compose, 'run', '--rm', 'migrate'], here, env),
            /migrated in \/repo\/apps\/stateful/,
          );
        await sh('docker', [...compose, 'up', '--detach', '--wait'], here, env);
        assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
        // The optimiser writes its cache below the copied tree, as the image's user.
        const image = await fetch(`http://127.0.0.1:${port}/_next/image?url=%2Fpixel.png&w=64&q=75`, {
          headers: { accept: 'image/webp' },
        });
        assert.equal(image.headers.get('content-type'), 'image/webp');
        const cached = "console.log(require('fs').readdirSync('.next/cache/images').length)";
        assert.match(
          await sh('docker', [...compose, 'exec', '-T', profile, 'node', '-e', cached], here, env),
          /^[1-9]/m,
        );
      } finally {
        await tryRun('docker', [...compose, 'down', '--volumes'], here, env);
        await tryRun('docker', ['image', 'rm', named], here);
      }
    } finally {
      await tryRun('docker', ['image', 'rm', tag], here);
    }
  });
}

test("publish pushes every app's image under build-<hash>, build-<hash>-<version> and the commit, and a commit that changes no input of the builds only tags them", async () => {
  // The forge's registry: one on loopback, and a Docker config of the test's own, which holds no login.
  const limits = ['--cpus', '4', '--memory', '6g', '--pids-limit', '1000'];
  const started = await sh('docker', ['run', '-d', '--rm', ...limits, '-p', '127.0.0.1::5000', 'registry:2'], here);
  const container = /^[0-9a-f]{64}$/m.exec(started)?.[0] ?? '';
  assert.ok(container, started);
  const registry = (await sh('docker', ['port', container, '5000/tcp'], here)).trim().split('\n')[0] ?? '';
  const env = { IMAGE_PREFIX: `${registry}/acme`, DOCKER_CONFIG: join(here, 'docker-config') };
  put(here, { 'docker-config/config.json': {} });
  const digest = async (ref: string) =>
    JSON.parse(
      await sh('docker', ['buildx', 'imagetools', 'inspect', '--format', '{{json .Manifest}}', ref], here, env),
    ).digest as string;
  const commit = async (...args: string[]) => {
    const ran = await git(repo, 'commit', '-q', '--no-verify', ...args);
    assert.ok(ran.ok, ran.output);
    return (await sh('git', ['rev-parse', 'HEAD'], repo)).trim();
  };
  try {
    const first = await commit('-m', 'the app');
    const pushed = await tryRun('mise', ['run', 'publish'], repo, env);
    assert.ok(pushed.ok, pushed.output);
    const built: Record<string, string> = {};
    const builds: Record<string, string> = {};
    for (const app of PROFILES) {
      // The key is the hash Turbo gives the app's build in mise's environment, the one the build ran with.
      const { build } = await hashes(app);
      builds[app] = build ?? '';
      const image = `${registry}/acme/${app}`;
      assert.match(pushed.output, new RegExp(`${image}:build-${build} is missing, building it from apps/${app}`));
      built[app] = await digest(`${image}:build-${build}`);
      assert.equal(await digest(`${image}:${first}`), built[app]);
    }

    const second = await commit('--allow-empty', '-m', 'nothing the build reads');
    const tagged = await tryRun('mise', ['run', 'publish'], repo, env);
    assert.ok(tagged.ok, tagged.output);
    assert.doesNotMatch(tagged.output, /buildx build|building it/);
    for (const app of PROFILES) {
      const image = `${registry}/acme/${app}`;
      // The commit has no tag, so its version is 0.0.0.
      assert.match(
        tagged.output,
        new RegExp(`${image}:build-${builds[app]}-0\\.0\\.0 is there already, tagging it ${second}`),
      );
      assert.equal(await digest(`${image}:${second}`), built[app]);
    }
  } finally {
    await tryRun('docker', ['rm', '-f', container], here);
    for (const app of PROFILES)
      await tryRun('sh', ['-c', `docker image ls -q '${registry}/acme/${app}' | xargs -r docker image rm -f`], here);
  }
});

test('the repo around the apps passes its own test, which includes check', async () => {
  await pass(repo, 'acme', 'test');
});
