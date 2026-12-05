// plx-ci image as a process, at the root of a checkout, against the fake
// builder, registry and turbo of testing/fakeDocker.ts. The machine is told to
// the process through Node's own process.platform and process.arch.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { type Call, type FakeDocker, fakeDocker } from '../testing/fakeDocker.ts';

const BIN = join(import.meta.dirname, '..', 'bin.ts');
const HASH = '0f2a3f35123dfd73';
const SOLVER = '9e1d5b7a0c3f2e41';
/** The hash of each app's build, as Turbo's dry run answers it. */
const HASHES = { '@acme/website': HASH, '@acme/solver': SOLVER };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const write = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

/** An app's package: its name and a build script. */
const pkg = (name: string, build: string) => JSON.stringify({ name, private: true, scripts: { build } });

/**
 * A committed checkout with two apps, each a workspace package with a build and a Dockerfile: website, built by Next,
 * and solver, whose build writes dist/. Neither has built: the step reads no file a build writes.
 */
function checkout(): { root: string; sha: string } {
  const root = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(root);
  write(join(root, 'package.json'), JSON.stringify({ private: true, devDependencies: { turbo: '^2.9.0' } }));
  write(join(root, 'apps/website/package.json'), pkg('@acme/website', 'next build'));
  write(join(root, 'apps/website/Dockerfile'), 'FROM scratch\n');
  write(join(root, 'apps/solver/package.json'), pkg('@acme/solver', 'mkdir -p dist && cp src/main.txt dist/'));
  write(join(root, 'apps/solver/Dockerfile'), 'FROM scratch\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  git('init', '-q');
  git('add', '-A');
  git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'one');
  return { root, sha: git('rev-parse', 'HEAD') };
}

/** The fakes in `dir`, the dry run answering HASHES. */
const fakes = (dir: string, options: Parameters<typeof fakeDocker>[1] = {}): FakeDocker =>
  fakeDocker(dir, { hashes: HASHES, ...options });

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** plx-ci with `args` in `cwd`, the fakes first on the PATH, `env` and nothing else of this process's, on `machine`. */
function plxCi(
  cwd: string,
  args: string[],
  bin: string,
  env: Record<string, string> = {},
  machine: [string, string] = ['linux', 'x64'],
): Ran {
  const [platform, arch] = machine;
  const as = `data:text/javascript,Object.defineProperty(process,'platform',{value:'${platform}'});Object.defineProperty(process,'arch',{value:'${arch}'})`;
  const ran = spawnSync(process.execPath, ['--import', as, BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME ?? '', ...env },
  });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

const ENV = { GITHUB_REPOSITORY: 'acme/web' };
const BOTH = [`ghcr.io/acme/website:build-${HASH}`, `ghcr.io/acme/solver:build-${SOLVER}`];
const builds = (calls: Call[]) => calls.filter((c) => c.args[1] === 'build');
const pushed = (calls: Call[]) => calls.filter((c) => c.args[1] === 'build' || c.args[2] === 'create');
const flagged = (args: string[], flag: string) => args.filter((_, i) => args[i - 1] === flag);

test('an app whose build hash the registry holds gets the commit’s tag, and nothing is built', () => {
  const { root, sha } = checkout();
  const fake = fakes(root, { holds: BOTH });
  const ran = plxCi(root, ['image'], fake.bin, { GITHUB_REPOSITORY: 'Acme/web' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, `ghcr.io/acme/solver:${sha} (tagged)\nghcr.io/acme/website:${sha} (tagged)\n`);
  const inspect = (app: string, hash: string) => [
    'buildx',
    'imagetools',
    'inspect',
    '--format',
    '{{json .Manifest}}',
    `ghcr.io/acme/${app}:build-${hash}`,
  ];
  const create = (app: string, hash: string) => [
    'buildx',
    'imagetools',
    'create',
    '--prefer-index=false',
    '--tag',
    `ghcr.io/acme/${app}:${sha}`,
    `ghcr.io/acme/${app}:build-${hash}`,
  ];
  // Every app is looked up before the first is tagged.
  assert.deepEqual(
    fake.calls().map((c) => c.args),
    [inspect('solver', SOLVER), inspect('website', HASH), create('solver', SOLVER), create('website', HASH)],
  );
  // The commit's tag names the very manifest build-<hash> does.
  assert.equal(fake.held()[`ghcr.io/acme/website:${sha}`], fake.held()[`ghcr.io/acme/website:build-${HASH}`]);
});

test('the key is the hash of Turbo’s dry run of the apps’ builds, asked once, in the step’s environment, of no remote cache', () => {
  const { root } = checkout();
  // A build ID Next left behind says another hash, and does not count.
  write(join(root, 'apps/website/.next/BUILD_ID'), 'ffffffffffffffff');
  const fake = fakes(root, { holds: BOTH });
  const env = { ...ENV, PLX_PLATFORM: 'linux-x64', TURBO_API: 'https://cache.example.com', TURBO_TOKEN: 'a-token' };
  const ran = plxCi(root, ['image'], fake.bin, env);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(fake.dryRuns(), [
    {
      args: ['run', 'build', '--dry=json', '--filter=@acme/solver', '--filter=@acme/website'],
      // A variable a build's hash reads reaches the dry run as the step has it; the remote cache is asked nothing.
      env: {
        PLX_PLATFORM: 'linux-x64',
        TURBO_API: '',
        TURBO_TEAM: '',
        TURBO_TEAMID: '',
        TURBO_TOKEN: '',
        TURBO_CACHE: 'local:r',
      },
    },
  ]);
});

test('a missing image is built from apps/<app>/ with its Dockerfile, for linux/amd64, and pushed under both tags', () => {
  const { root, sha } = checkout();
  const fake = fakes(root, { holds: [`registry.example/acme/website:build-${HASH}`] });
  // IMAGE_PREFIX names another registry than the forge's.
  const ran = plxCi(root, ['--json', 'image'], fake.bin, {
    IMAGE_PREFIX: 'registry.example/Acme/',
    GITHUB_REPOSITORY: 'o/r',
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), [
    {
      app: 'solver',
      image: `registry.example/acme/solver:${sha}`,
      built: true,
      tags: [`build-${SOLVER}`, sha],
      digest: 'sha256:built',
    },
    { app: 'website', image: `registry.example/acme/website:${sha}`, built: false, tags: [`build-${HASH}`, sha] },
  ]);
  const [build, ...more] = builds(fake.calls());
  assert.equal(more.length, 0);
  const args = build?.args ?? [];
  const app = join(root, 'apps', 'solver');
  assert.deepEqual(args.slice(0, 7), [
    'buildx',
    'build',
    app,
    '--file',
    join(app, 'Dockerfile'),
    '--platform',
    'linux/amd64',
  ]);
  assert.deepEqual(flagged(args, '--tag'), [
    `registry.example/acme/solver:build-${SOLVER}`,
    `registry.example/acme/solver:${sha}`,
  ]);
  assert.deepEqual(flagged(args, '--build-arg'), ['APP=solver']);
  assert.deepEqual(flagged(args, '--output'), ['type=image,push=true,oci-mediatypes=true']);
  assert.ok(args.includes('--provenance=false') && args.includes('--sbom=false'), args.join(' '));
  // No layer cache, no secret and no builder of the BuildKit service: this machine's Docker builds.
  assert.doesNotMatch(args.join(' '), /--cache-from|--cache-to|--secret|--builder/);
  assert.equal(build?.env.SOURCE_DATE_EPOCH, '0');
  assert.equal(fake.held()[`registry.example/acme/solver:${sha}`], 'sha256:built');
  assert.equal(fake.held()[`registry.example/acme/solver:build-${SOLVER}`], 'sha256:built');
});

test('no app changed: every app is tagged and nothing is built, on any machine', () => {
  const { root, sha } = checkout();
  const fake = fakes(root, { holds: BOTH });
  const ran = plxCi(root, ['image'], fake.bin, ENV, ['darwin', 'arm64']);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, `ghcr.io/acme/solver:${sha} (tagged)\nghcr.io/acme/website:${sha} (tagged)\n`);
  assert.deepEqual(builds(fake.calls()), []);
});

test('with BUILDKIT_HOST the image is built by that BuildKit service, through a builder made once', () => {
  const { root } = checkout();
  const holds = [`ghcr.io/acme/website:build-${HASH}`];
  const fake = fakes(root, { holds });
  const env = { ...ENV, BUILDKIT_HOST: 'tcp://127.0.0.1:4321' };
  assert.equal(plxCi(root, ['image'], fake.bin, env).status, 0);
  assert.deepEqual(
    fake
      .calls()
      .filter((c) => ['inspect', 'create'].includes(c.args[1] ?? ''))
      .map((c) => c.args),
    [
      ['buildx', 'inspect', 'plexus-buildkit'],
      ['buildx', 'create', '--name', 'plexus-buildkit', '--driver', 'remote', 'tcp://127.0.0.1:4321'],
    ],
  );
  assert.deepEqual(flagged(builds(fake.calls())[0]?.args ?? [], '--builder'), ['plexus-buildkit']);
  const again = fakes(join(root, 'again'), { holds, builders: ['plexus-buildkit'] });
  assert.equal(plxCi(root, ['image'], again.bin, env).status, 0);
  assert.ok(!again.calls().some((c) => c.args[1] === 'create'));
});

test('a builder another run made between the look and the create is used', () => {
  const { root } = checkout();
  const fake = fakes(root, { holds: [`ghcr.io/acme/website:build-${HASH}`], raced: true });
  const ran = plxCi(root, ['image'], fake.bin, { ...ENV, BUILDKIT_HOST: 'tcp://127.0.0.1:4321' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(flagged(builds(fake.calls())[0]?.args ?? [], '--builder'), ['plexus-buildkit']);
});

test('a machine of another platform than Linux x64 is refused before any image is made, naming the apps to build, in one line', () => {
  const { root } = checkout();
  const fake = fakes(root);
  const ran = plxCi(root, ['image'], fake.bin, ENV, ['darwin', 'arm64']);
  assert.equal(ran.status, 1);
  assert.equal(ran.stderr.trim().split('\n').length, 1, ran.stderr);
  assert.match(ran.stderr, /apps\/solver, apps\/website.*darwin-arm64.*linux\/amd64/);
  assert.deepEqual(pushed(fake.calls()), []);
  assert.deepEqual(fake.held(), {});
});

test('Linux on another architecture than x64 is refused alike, naming only the apps it would build', () => {
  const { root } = checkout();
  const fake = fakes(root, { holds: [`ghcr.io/acme/website:build-${HASH}`] });
  const ran = plxCi(root, ['image'], fake.bin, ENV, ['linux', 'arm64']);
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /apps\/solver.*linux-arm64.*linux\/amd64/);
  assert.doesNotMatch(ran.stderr, /apps\/website/);
  assert.deepEqual(pushed(fake.calls()), []);
});

test('a refused login is an error, never a missing image', () => {
  const { root } = checkout();
  const fake = fakes(root, {
    fails:
      'ERROR: failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://ghcr.io/token?scope=repository%3Aacme%2Fsolver%3Apull&service=ghcr.io: 401 Unauthorized',
  });
  const ran = plxCi(root, ['image'], fake.bin, ENV);
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, new RegExp(`could not look up ghcr\\.io/acme/solver:build-${SOLVER}: .*401`, 's'));
  assert.deepEqual(pushed(fake.calls()), []);
});

test('any other answer of the registry is an error too, though its text says “found” in another sense', () => {
  const { root } = checkout();
  const ref = `registry.example/foundation/solver:build-${SOLVER}`;
  const fake = fakes(root, {
    fails: `ERROR: unexpected status from HEAD request to https://registry.example/v2/foundation/solver/manifests/build-${SOLVER}: 500 Internal Server Error`,
  });
  const ran = plxCi(root, ['image'], fake.bin, { IMAGE_PREFIX: 'registry.example/foundation' });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, new RegExp(`could not look up ${ref}: .*500 Internal Server Error`, 's'));
  assert.deepEqual(
    fake.calls().map((c) => c.args.slice(0, 3)),
    [['buildx', 'imagetools', 'inspect']],
  );
  assert.deepEqual(fake.held(), {});
});

test('a repo without apps does nothing and passes, also where no registry is named, as on a developer’s machine', () => {
  const root = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(root);
  write(join(root, 'package.json'), '{}');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const fake = fakes(root);
  // Neither IMAGE_PREFIX nor GITHUB_REPOSITORY: the repo's publish verb runs the step in every app repo.
  const ran = plxCi(root, ['image'], fake.bin);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /no app/);
  assert.deepEqual(fake.calls(), []);
  assert.deepEqual(fake.dryRuns(), []);
});

test('an app whose Dockerfile is still in docker/ is no app, and is not found', () => {
  const { root } = checkout();
  mkdirSync(join(root, 'apps/website/docker'));
  renameSync(join(root, 'apps/website/Dockerfile'), join(root, 'apps/website/docker/Dockerfile'));
  const fake = fakes(root, { holds: BOTH });
  const ran = plxCi(root, ['--json', 'image'], fake.bin, ENV);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(
    (JSON.parse(ran.stdout) as { app: string }[]).map((i) => i.app),
    ['solver'],
  );
});

test('a checkout whose own path ends in apps/<name> is still the root', () => {
  const { root } = checkout();
  const base = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(base);
  mkdirSync(join(base, 'apps'));
  const moved = join(base, 'apps', 'myrepo');
  renameSync(root, moved);
  const fake = fakes(base, { holds: BOTH });
  const ran = plxCi(moved, ['image'], fake.bin, ENV);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim().split('\n').length, 2);
});

test('it runs at the checkout’s root alone: in an app’s directory or elsewhere it is refused, and says where it runs', () => {
  const { root } = checkout();
  mkdirSync(join(root, 'packages', 'util'), { recursive: true });
  const fake = fakes(root);
  for (const cwd of [join(root, 'apps', 'website'), join(root, 'packages', 'util')]) {
    const ran = plxCi(cwd, ['image'], fake.bin, ENV);
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /checkout’s root/);
  }
  assert.deepEqual(fake.calls(), []);
  assert.deepEqual(fake.dryRuns(), []);
});

test('an app that is no workspace package with a name and a build script is refused, named, before anything is asked or made', () => {
  for (const [what, manifest] of [
    ['no package.json', undefined],
    ['no name', JSON.stringify({ scripts: { build: 'make' } })],
    ['no build script', JSON.stringify({ name: '@acme/shop', scripts: { dev: 'make dev' } })],
  ] as const) {
    const { root } = checkout();
    write(join(root, 'apps/shop/Dockerfile'), 'FROM scratch\n');
    if (manifest) write(join(root, 'apps/shop/package.json'), manifest);
    const fake = fakes(root, { holds: BOTH });
    // Neither IMAGE_PREFIX nor GITHUB_REPOSITORY: the app is refused before where the images live is asked.
    const ran = plxCi(root, ['image'], fake.bin);
    assert.equal(ran.status, 2, `${what}: ${ran.stderr}`);
    assert.match(ran.stderr, /apps\/shop.*apps\/shop\/package\.json with a name and a build script/, what);
    assert.deepEqual(fake.calls(), [], what);
    assert.deepEqual(fake.dryRuns(), [], what);
  }
});

test('inside a Turbo task, whose environment lacks what the build’s hash reads, it is refused before anything is asked', () => {
  const { root } = checkout();
  const fake = fakes(root, { holds: BOTH });
  // Turbo sets TURBO_HASH in every task it runs, and hands the task only the variables the task names.
  const ran = plxCi(root, ['image'], fake.bin, { ...ENV, TURBO_HASH: '5a7e2c41d09b8f36' });
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stderr, /Turbo task/);
  assert.deepEqual(fake.calls(), []);
  assert.deepEqual(fake.dryRuns(), []);
});

test('outside a checkout it is a usage error', () => {
  const base = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(base);
  write(join(base, 'apps/shop/Dockerfile'), 'FROM scratch\n');
  const fake = fakes(base);
  for (const cwd of [base, join(base, 'apps', 'shop')]) {
    const ran = plxCi(cwd, ['image'], fake.bin, ENV);
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /checkout/);
  }
  assert.deepEqual(fake.calls(), []);
});
