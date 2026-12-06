// plx-ci image as a process, at the root of a checkout, against the fake
// builder, registry, crane and turbo of testing/fakeDocker.ts; and once against
// this machine's Docker daemon, crane and a throwaway registry on 127.0.0.1.
// The machine is told to the process through Node's own process.platform and
// process.arch.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { type Call, type FakeDocker, fakeDocker, fakeTurbo, type Held } from '../testing/fakeDocker.ts';

const BIN = join(import.meta.dirname, '..', 'bin.ts');
const HASH = '0f2a3f35123dfd73';
const SOLVER = '9e1d5b7a0c3f2e41';
/** The hash of each app's build, as Turbo's dry run answers it. */
const HASHES = { '@acme/website': HASH, '@acme/solver': SOLVER };
/** The commit an image found in the registry was first made at. */
const FIRST = 'a'.repeat(40);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const write = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

/** git in `cwd`, unsigned and with an identity of its own. */
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();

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
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'one');
  return { root, sha: git(root, 'rev-parse', 'HEAD') };
}

/** The three values of an image first made at `commit` from the build of `hash`, with `version`. */
const values = (hash: string, version: string, commit = FIRST) => ({
  PLEXUS_BUILD_COMMIT_HASH: commit,
  PLEXUS_TURBO_BUILD_HASH: hash,
  PLEXUS_SEMANTIC_VERSION: version,
});

/** The labels of such an image: the commit and the hash by the variables' names, the version as OCI's. */
const labels = (hash: string, version: string, commit = FIRST) => ({
  PLEXUS_BUILD_COMMIT_HASH: commit,
  PLEXUS_TURBO_BUILD_HASH: hash,
  'org.opencontainers.image.version': version,
});

/** An image the step made, held under `tag` of `repo`: the build of `hash`, first made at FIRST, with `version`. */
const made = (repo: string, hash: string, tag: string, version: string): Held => ({
  ref: `${repo}:${tag}`,
  env: values(hash, version),
  labels: labels(hash, version),
});

/** Both apps' images under their build hash and the version 0.0.0, in the forge's registry. */
const VERSIONED = [
  made('ghcr.io/acme/website', HASH, `build-${HASH}-0.0.0`, '0.0.0'),
  made('ghcr.io/acme/solver', SOLVER, `build-${SOLVER}-0.0.0`, '0.0.0'),
];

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
const builds = (calls: Call[]) => calls.filter((c) => c.args[1] === 'build');
const mutates = (calls: Call[]) => calls.filter((c) => c.tool === 'crane');
const pushed = (calls: Call[]) =>
  calls.filter((c) => c.args[1] === 'build' || c.args[2] === 'create' || c.tool === 'crane');
const flagged = (args: string[], flag: string) => args.filter((_, i) => args[i - 1] === flag);
/** An image's environment as a map. */
const envOf = (env: string[] = []) =>
  Object.fromEntries(env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));

const inspect = (ref: string) => ['buildx', 'imagetools', 'inspect', '--format', '{{json .Manifest}}', ref];
const inspectConfig = (ref: string) => ['buildx', 'imagetools', 'inspect', '--format', '{{json .Image}}', ref];
const create = (from: string, ...tags: string[]) => [
  'buildx',
  'imagetools',
  'create',
  '--prefer-index=false',
  ...tags.flatMap((tag) => ['--tag', tag]),
  from,
];

test('an app whose build hash and version the registry holds gets the commit’s tag, and nothing is built or derived', () => {
  const { root, sha } = checkout();
  const fake = fakes(root, { holds: VERSIONED });
  const ran = plxCi(root, ['image'], fake.bin, { GITHUB_REPOSITORY: 'Acme/web' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, `ghcr.io/acme/solver:${sha} (tagged)\nghcr.io/acme/website:${sha} (tagged)\n`);
  const solver = `ghcr.io/acme/solver:build-${SOLVER}-0.0.0`;
  const website = `ghcr.io/acme/website:build-${HASH}-0.0.0`;
  // Every app is looked up, by one call, before the first is tagged.
  assert.deepEqual(
    fake.calls().map((c) => c.args),
    [
      inspect(solver),
      inspect(website),
      create(solver, `ghcr.io/acme/solver:${sha}`),
      create(website, `ghcr.io/acme/website:${sha}`),
    ],
  );
  // The commit's tag names the very manifest build-<hash>-<version> does.
  assert.equal(fake.held()[`ghcr.io/acme/website:${sha}`], fake.held()[website]);
});

test('the key is the hash of Turbo’s dry run of the apps’ builds, asked once, in the step’s environment, of no remote cache', () => {
  const { root } = checkout();
  // A build ID Next left behind says another hash, and does not count.
  write(join(root, 'apps/website/.next/BUILD_ID'), 'ffffffffffffffff');
  const fake = fakes(root, { holds: VERSIONED });
  const env = { ...ENV, PLX_PLATFORM: 'linux-x64', TURBO_API: 'https://cache.example.com', TURBO_TOKEN: 'a-token' };
  const ran = plxCi(root, ['image'], fake.bin, env);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(fake.dryRuns(), [
    {
      tool: 'turbo',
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

test('a missing image is built from apps/<app>/ for linux/amd64, then given the commit, the build hash and the version, and pushed under all three names', () => {
  const { root, sha } = checkout();
  const fake = fakes(root, {
    holds: [made('registry.example/acme/website', HASH, `build-${HASH}-0.0.0`, '0.0.0')],
  });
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
      made: 'built',
      version: '0.0.0',
      tags: [`build-${SOLVER}`, `build-${SOLVER}-0.0.0`, sha],
    },
    {
      app: 'website',
      image: `registry.example/acme/website:${sha}`,
      made: 'tagged',
      version: '0.0.0',
      tags: [`build-${HASH}-0.0.0`, sha],
    },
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
  // The build is pushed under the build hash alone, and is made the image of the version from there.
  const alone = `registry.example/acme/solver:build-${SOLVER}`;
  const versioned = `registry.example/acme/solver:build-${SOLVER}-0.0.0`;
  assert.deepEqual(flagged(args, '--tag'), [alone]);
  // No value of the three reaches the build: the build output alone is the image's content.
  assert.deepEqual(flagged(args, '--build-arg'), ['APP=solver']);
  assert.deepEqual(flagged(args, '--output'), ['type=image,push=true,oci-mediatypes=true']);
  assert.ok(args.includes('--provenance=false') && args.includes('--sbom=false'), args.join(' '));
  // No layer cache, no secret and no builder of the BuildKit service: this machine's Docker builds.
  assert.doesNotMatch(args.join(' '), /--cache-from|--cache-to|--secret|--builder/);
  assert.equal(build?.env.SOURCE_DATE_EPOCH, '0');
  assert.deepEqual(
    mutates(fake.calls()).map((c) => c.args),
    [
      [
        'mutate',
        alone,
        ...['--env', `PLEXUS_BUILD_COMMIT_HASH=${sha}`],
        ...['--env', `PLEXUS_TURBO_BUILD_HASH=${SOLVER}`],
        ...['--env', 'PLEXUS_SEMANTIC_VERSION=0.0.0'],
        ...['--label', `PLEXUS_BUILD_COMMIT_HASH=${sha}`],
        ...['--label', `PLEXUS_TURBO_BUILD_HASH=${SOLVER}`],
        ...['--label', 'org.opencontainers.image.version=0.0.0'],
        ...['--tag', versioned],
      ],
    ],
  );
  const held = fake.held();
  assert.notEqual(held[versioned], 'sha256:built');
  assert.equal(held[`registry.example/acme/solver:${sha}`], held[versioned]);
  assert.equal(held[alone], held[versioned]);
  const config = fake.config(`registry.example/acme/solver:${sha}`);
  assert.deepEqual(envOf(config?.Env), { PATH: '/usr/bin', ...values(SOLVER, '0.0.0', sha) });
  assert.deepEqual(config?.Labels, labels(SOLVER, '0.0.0', sha));
  // None of the three is an input of the builds' hashes: the dry run is given none of them.
  assert.deepEqual(
    fake.dryRuns().flatMap((c) => Object.keys(c.env).filter((n) => n.startsWith('PLEXUS_'))),
    [],
  );
});

test('an app whose build hash has an image under another version gets one made from it, the version added and nothing built, on any machine', () => {
  const { root, sha } = checkout();
  // Two versions on the commit: the higher is its version.
  git(root, 'tag', '0.1.0');
  git(root, 'tag', '0.2.0');
  const holds = [
    made('ghcr.io/acme/website', HASH, `build-${HASH}`, '0.0.0'),
    made('ghcr.io/acme/solver', SOLVER, `build-${SOLVER}`, '0.0.0'),
  ];
  const fake = fakes(root, { holds });
  const ran = plxCi(root, ['image'], fake.bin, ENV, ['darwin', 'arm64']);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, `ghcr.io/acme/solver:${sha} (derived)\nghcr.io/acme/website:${sha} (derived)\n`);
  assert.deepEqual(builds(fake.calls()), []);
  const solver = (tag: string) => `ghcr.io/acme/solver:${tag}`;
  const website = (tag: string) => `ghcr.io/acme/website:${tag}`;
  const derive = (alone: string, versioned: string) => [
    'mutate',
    alone,
    ...['--env', 'PLEXUS_SEMANTIC_VERSION=0.2.0'],
    ...['--label', 'org.opencontainers.image.version=0.2.0'],
    ...['--tag', versioned],
  ];
  // Two lookups for each app, every app's before the first image is made: the version's, then the build hash's alone.
  assert.deepEqual(
    fake.calls().map((c) => c.args),
    [
      inspect(solver(`build-${SOLVER}-0.2.0`)),
      inspectConfig(solver(`build-${SOLVER}`)),
      inspect(website(`build-${HASH}-0.2.0`)),
      inspectConfig(website(`build-${HASH}`)),
      derive(solver(`build-${SOLVER}`), solver(`build-${SOLVER}-0.2.0`)),
      create(solver(`build-${SOLVER}-0.2.0`), solver(sha)),
      derive(website(`build-${HASH}`), website(`build-${HASH}-0.2.0`)),
      create(website(`build-${HASH}-0.2.0`), website(sha)),
    ],
  );
  // The commit's tag names the new image, which knows the commit and the hash of the build it was first made from.
  const config = fake.config(website(sha));
  assert.equal(fake.held()[website(sha)], fake.held()[website(`build-${HASH}-0.2.0`)]);
  assert.deepEqual(envOf(config?.Env), { PATH: '/usr/bin', ...values(HASH, '0.2.0') });
  assert.deepEqual(config?.Labels, labels(HASH, '0.2.0'));
  // The image under the build hash alone stays as it was first made.
  assert.equal(fake.held()[website(`build-${HASH}`)], 'sha256:held0');
});

test('an image under the build hash alone that does not carry that hash, as an earlier image step made it, is built again', () => {
  const { root, sha } = checkout();
  // solver's carries no label at all; website's is labelled with the hash of another build.
  const fake = fakes(root, {
    holds: [
      `ghcr.io/acme/solver:build-${SOLVER}`,
      made('ghcr.io/acme/website', 'f'.repeat(16), `build-${HASH}`, '0.0.0'),
    ],
  });
  const ran = plxCi(root, ['image'], fake.bin, ENV);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, `ghcr.io/acme/solver:${sha} (built)\nghcr.io/acme/website:${sha} (built)\n`);
  assert.equal(builds(fake.calls()).length, 2);
  assert.deepEqual(fake.config(`ghcr.io/acme/solver:build-${SOLVER}`)?.Labels, labels(SOLVER, '0.0.0', sha));
  assert.deepEqual(fake.config(`ghcr.io/acme/website:${sha}`)?.Labels, labels(HASH, '0.0.0', sha));
});

test('without crane, an image to build or to make for a version is refused before anything is built or pushed', () => {
  for (const holds of [[], [made('ghcr.io/acme/solver', SOLVER, `build-${SOLVER}`, '0.0.0')]]) {
    const { root } = checkout();
    const fake = fakes(root, { holds, crane: false });
    const ran = plxCi(root, ['image'], fake.bin, ENV);
    assert.equal(ran.status, 1, ran.stderr);
    assert.match(ran.stderr, /crane could not run.*mise\.toml pins it/);
    assert.deepEqual(pushed(fake.calls()), []);
  }
});

test('the step does the same on every branch: it reads no branch’s name', () => {
  const runs = ['main', 'env/production', 'env/staging'].map((branch) => {
    const { root, sha } = checkout();
    if (branch !== 'main') git(root, 'switch', '-q', '-c', branch);
    const fake = fakes(root, { holds: [VERSIONED[0] as Held] });
    const ran = plxCi(root, ['image'], fake.bin, ENV);
    assert.equal(ran.status, 0, ran.stderr);
    // What differs between two checkouts is their commit and their directory, and the scratch file of a build.
    return JSON.stringify([ran.stdout, fake.calls()])
      .replaceAll(sha, '<commit>')
      .replaceAll(root, '<root>')
      .replace(/plx-ci-build-[0-9a-f]+/g, '<out>');
  });
  assert.equal(new Set(runs).size, 1, runs.join('\n'));
});

test('in a shallow clone, which cannot tell its version, it is refused before anything is asked or made', () => {
  const { root } = checkout();
  git(root, 'tag', '0.1.0');
  const clone = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(clone);
  git(clone, 'clone', '-q', '--depth', '1', `file://${root}`, 'job');
  const fake = fakes(clone, { holds: VERSIONED });
  const ran = plxCi(join(clone, 'job'), ['image'], fake.bin, ENV);
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /shallow clone.*fetch-depth: 0/s);
  assert.deepEqual(fake.calls(), []);
});

test('with BUILDKIT_HOST the image is built by that BuildKit service, through a builder made once', () => {
  const { root } = checkout();
  const holds = [VERSIONED[0] as Held];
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
  const fake = fakes(root, { holds: [VERSIONED[0] as Held], raced: true });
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
  const fake = fakes(root, { holds: [VERSIONED[0] as Held] });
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
  assert.match(ran.stderr, new RegExp(`could not look up ghcr\\.io/acme/solver:build-${SOLVER}-0\\.0\\.0: .*401`, 's'));
  assert.deepEqual(pushed(fake.calls()), []);
});

test('any other answer of the registry is an error too, though its text says “found” in another sense', () => {
  const { root } = checkout();
  const ref = `registry.example/foundation/solver:build-${SOLVER}-0.0.0`;
  const fake = fakes(root, {
    fails: `ERROR: unexpected status from HEAD request to https://registry.example/v2/foundation/solver/manifests/build-${SOLVER}-0.0.0: 500 Internal Server Error`,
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
  const fake = fakes(root, { holds: VERSIONED });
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
  const fake = fakes(base, { holds: VERSIONED });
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
    const fake = fakes(root, { holds: VERSIONED });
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
  const fake = fakes(root, { holds: VERSIONED });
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

// --- against this machine's Docker daemon, crane and a throwaway registry -------------------------

/** A command's stdout, trimmed; it throws where the command fails. */
const out = (command: string, args: string[], env?: NodeJS.ProcessEnv): string =>
  execFileSync(command, args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** Whether a command succeeds in `cwd`, its output dropped. */
const works = (command: string, args: string[], cwd?: string): boolean =>
  spawnSync(command, args, { cwd, stdio: 'ignore' }).status === 0;

/** Why the step cannot run against this machine's Docker daemon and crane, if it cannot. */
function noRegistry(): string | undefined {
  if (!works('docker', ['info'])) return 'no Docker daemon reachable';
  if (!works('docker', ['image', 'inspect', 'registry:2']) && !works('docker', ['pull', '-q', 'registry:2']))
    return 'registry:2 is not on this machine and could not be pulled';
  // Where the step runs, outside this checkout, where a shim of this checkout's pin finds no crane.
  if (!works('crane', ['version'], tmpdir())) return 'crane is not on the PATH';
  return undefined;
}

/**
 * One app, shop, whose image copies one file: built at a commit without a tag, made again for the tag 0.1.0 on the
 * same commit, and only tagged for the next commit, which changes nothing the build reads. The registry is a
 * registry:2 on 127.0.0.1, the Docker config one of the test's own, the hash the fake turbo's; the images are built
 * by this machine's Docker and changed by crane. Everything it creates is named plx-ci-image-<pid>… and is removed
 * when it ends.
 */
test('against a registry: a new version is an image with the very layers of the old one and the new version', (t) => {
  const why = noRegistry();
  if (why) {
    t.skip(`${why}; skipped`);
    return;
  }
  const run = `plx-ci-image-${process.pid}`;
  const root = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(root);
  const repo = join(root, 'repo');
  write(join(repo, 'package.json'), JSON.stringify({ private: true }));
  write(join(repo, 'apps/shop/package.json'), pkg('@acme/shop', 'true'));
  write(join(repo, 'apps/shop/Dockerfile'), 'FROM scratch\nCOPY package.json /shop.json\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'the app');
  const first = git(repo, 'rev-parse', 'HEAD');
  const turbo = fakeTurbo(root, { '@acme/shop': HASH });
  write(join(root, 'docker-config', 'config.json'), '{}');
  const docker = { ...process.env, DOCKER_CONFIG: join(root, 'docker-config') };
  const cleanup = () => {
    spawnSync('docker', ['rm', '-f', '-v', `${run}-registry`], { stdio: 'ignore' });
    // By reference, never by id: a run beside this one may have built the same image.
    const refs = out('docker', ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}'])
      .split('\n')
      .filter((ref) => ref.includes(`/${run}/`));
    for (const ref of refs) spawnSync('docker', ['image', 'rm', ref], { stdio: 'ignore' });
  };
  // A signal while the body runs, as when the runner stops this file because another failed, would end the process at
  // once and leave the registry running. A listener holds it instead: the synchronous body runs to its end, cleans up
  // in finally, and the signal then ends the run, since the listener stays until the turn of the event loop after.
  const stopped = () => process.exit(130);
  process.once('SIGTERM', stopped).once('SIGINT', stopped);
  try {
    out('docker', ['run', '-d', '--rm', '--name', `${run}-registry`, '-p', '127.0.0.1::5000', 'registry:2']);
    const port = out('docker', ['port', `${run}-registry`, '5000/tcp'])
      .split('\n')[0]
      ?.replace(/.*:/, '');
    const prefix = `127.0.0.1:${port}/${run}`;
    const image = (tag: string) => `${prefix}/shop:${tag}`;
    const step = () => {
      const ran = plxCi(repo, ['image'], turbo.bin, { IMAGE_PREFIX: prefix, DOCKER_CONFIG: docker.DOCKER_CONFIG });
      assert.equal(ran.status, 0, ran.stderr);
      return ran.stdout;
    };
    const manifest = (tag: string) =>
      JSON.parse(out('crane', ['manifest', image(tag)], docker)) as { config: { digest: string }; layers: unknown[] };
    const config = (tag: string) =>
      JSON.parse(out('crane', ['config', image(tag)], docker)) as {
        config: { Env: string[]; Labels: Record<string, string> };
      };
    const digest = (tag: string) => out('crane', ['digest', image(tag)], docker);

    assert.equal(step(), `${image(first)} (built)\n`);
    const built = config(first).config;
    assert.deepEqual(envOf(built.Env), { PATH: envOf(built.Env).PATH, ...values(HASH, '0.0.0', first) });
    assert.deepEqual(built.Labels, labels(HASH, '0.0.0', first));

    git(repo, 'tag', '0.1.0');
    assert.equal(step(), `${image(first)} (derived)\n`);
    const [before, after] = [manifest(`build-${HASH}-0.0.0`), manifest(first)];
    assert.deepEqual(after.layers, before.layers);
    assert.notEqual(after.config.digest, before.config.digest);
    const { Env, Labels, ...rest } = config(first).config;
    assert.deepEqual(envOf(Env), { ...envOf(built.Env), PLEXUS_SEMANTIC_VERSION: '0.1.0' });
    assert.deepEqual(Labels, { ...built.Labels, 'org.opencontainers.image.version': '0.1.0' });
    const { Env: _env, Labels: _labels, ...was } = config(`build-${HASH}-0.0.0`).config;
    assert.deepEqual(rest, was);

    git(repo, 'commit', '-q', '--allow-empty', '-m', 'nothing the build reads');
    const second = git(repo, 'rev-parse', 'HEAD');
    assert.equal(step(), `${image(second)} (tagged)\n`);
    assert.equal(digest(second), digest(first));
    assert.equal(digest(first), digest(`build-${HASH}-0.1.0`));
  } finally {
    cleanup();
    setImmediate(() => process.off('SIGTERM', stopped).off('SIGINT', stopped));
  }
});
