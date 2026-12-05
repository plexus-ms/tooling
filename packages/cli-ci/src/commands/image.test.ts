// plx-ci image as a process, in an app's directory of a checkout, against the
// fake builder and registry of testing/fakeDocker.ts. The machine is told to
// the process through Node's own process.platform and process.arch.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { LOCKFILE } from '../testing/checkout.ts';
import { type Call, fakeDocker } from '../testing/fakeDocker.ts';

const BIN = join(import.meta.dirname, '..', 'bin.ts');
const HASH = '0f2a3f35123dfd73';
const SOLVER = '9e1d5b7a0c3f2e41';
const KEY = 'the-apps-key';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const write = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

/**
 * A committed checkout with two apps: website from app-nextjs, its build output in place with the build ID `id`
 * (none where it is null), and solver with a Dockerfile of its own, its build ID where Next leaves it.
 */
function checkout(id: string | null = HASH): { root: string; sha: string } {
  const root = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(root);
  write(join(root, 'package.json'), JSON.stringify({ devDependencies: { turbo: '^2.9.0' } }));
  write(join(root, 'pnpm-lock.yaml'), LOCKFILE);
  write(join(root, '.dockerignore'), '**/node_modules\n');
  write(join(root, 'apps/website/package.json'), JSON.stringify({ name: '@acme/website' }));
  write(join(root, 'apps/website/Dockerfile'), 'FROM scratch\n');
  write(join(root, 'apps/website/.next/standalone/apps/website/server.js'), '\n');
  if (id !== null) write(join(root, 'apps/website/.next/standalone/apps/website/.next/BUILD_ID'), id);
  write(join(root, 'apps/solver/package.json'), JSON.stringify({ name: '@acme/solver' }));
  write(join(root, 'apps/solver/Dockerfile'), 'FROM scratch\n');
  write(join(root, 'apps/solver/.next/BUILD_ID'), SOLVER);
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

const builds = (calls: Call[]) => calls.filter((c) => c.args[1] === 'build');
const flagged = (args: string[], flag: string) => args.filter((_, i) => args[i - 1] === flag);

test('an image the registry holds under build-<hash> gets the commit’s tag, and nothing is built', () => {
  const { root, sha } = checkout();
  const fake = fakeDocker(root, { holds: [`ghcr.io/acme/website:build-${HASH}`] });
  const ran = plxCi(join(root, 'apps', 'website'), ['image'], fake.bin, { GITHUB_REPOSITORY: 'Acme/web' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, `ghcr.io/acme/website:${sha} (tagged)\n`);
  assert.deepEqual(
    fake.calls().map((c) => c.args),
    [
      ['buildx', 'imagetools', 'inspect', '--format', '{{json .Manifest}}', `ghcr.io/acme/website:build-${HASH}`],
      [
        'buildx',
        'imagetools',
        'create',
        '--prefer-index=false',
        '--tag',
        `ghcr.io/acme/website:${sha}`,
        `ghcr.io/acme/website:build-${HASH}`,
      ],
    ],
  );
  // The commit's tag names the very manifest build-<hash> does.
  assert.equal(fake.held()[`ghcr.io/acme/website:${sha}`], fake.held()[`ghcr.io/acme/website:build-${HASH}`]);
});

test('a missing image is built from the build output with the app’s Dockerfile, for linux/amd64, and pushed under both tags', () => {
  const { root, sha } = checkout();
  const fake = fakeDocker(root);
  const app = join(root, 'apps', 'website');
  // IMAGE_PREFIX names another registry than the forge's; no key is needed, the output holds what the image runs.
  const ran = plxCi(app, ['--json', 'image'], fake.bin, {
    IMAGE_PREFIX: 'registry.example/Acme/',
    GITHUB_REPOSITORY: 'o/r',
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), {
    app: 'website',
    image: `registry.example/acme/website:${sha}`,
    built: true,
    tags: [`build-${HASH}`, sha],
    digest: 'sha256:built',
  });
  const [build, ...more] = builds(fake.calls());
  assert.equal(more.length, 0);
  const args = build?.args ?? [];
  assert.deepEqual(args.slice(0, 7), [
    'buildx',
    'build',
    join(app, '.next', 'standalone'),
    '--file',
    join(app, 'Dockerfile'),
    '--platform',
    'linux/amd64',
  ]);
  assert.deepEqual(flagged(args, '--tag'), [
    `registry.example/acme/website:build-${HASH}`,
    `registry.example/acme/website:${sha}`,
  ]);
  assert.deepEqual(flagged(args, '--build-arg'), ['APP=website']);
  assert.deepEqual(flagged(args, '--output'), ['type=image,push=true,oci-mediatypes=true']);
  assert.ok(args.includes('--provenance=false') && args.includes('--sbom=false'), args.join(' '));
  // No layer cache, no secret and no builder of the BuildKit service: this machine's Docker builds.
  assert.doesNotMatch(args.join(' '), /--cache-from|--cache-to|--secret|--builder|BUILD_HASH/);
  assert.equal(build?.env.SOURCE_DATE_EPOCH, '0');
  assert.deepEqual(fake.held(), {
    [`registry.example/acme/website:build-${HASH}`]: 'sha256:built',
    [`registry.example/acme/website:${sha}`]: 'sha256:built',
  });
});

test('with BUILDKIT_HOST the image is built by that BuildKit service, through a builder made once', () => {
  const { root } = checkout();
  const fake = fakeDocker(root);
  const app = join(root, 'apps', 'website');
  const env = { GITHUB_REPOSITORY: 'acme/web', BUILDKIT_HOST: 'tcp://127.0.0.1:4321' };
  assert.equal(plxCi(app, ['image'], fake.bin, env).status, 0);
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
  const again = fakeDocker(join(root, 'again'), { builders: ['plexus-buildkit'] });
  assert.equal(plxCi(app, ['image'], again.bin, env).status, 0);
  assert.ok(!again.calls().some((c) => c.args[1] === 'create'));
});

test('a builder another app’s run made between the look and the create is used, as the apps of a repo publish at once', () => {
  const { root } = checkout();
  const fake = fakeDocker(root, { raced: true });
  const env = { GITHUB_REPOSITORY: 'acme/web', BUILDKIT_HOST: 'tcp://127.0.0.1:4321' };
  const ran = plxCi(join(root, 'apps', 'website'), ['image'], fake.bin, env);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(flagged(builds(fake.calls())[0]?.args ?? [], '--builder'), ['plexus-buildkit']);
});

test('an output without BUILD_ID is refused before the registry is asked', () => {
  const { root } = checkout(null);
  // Next's own BUILD_ID beside the output, which a build cached without it leaves stale, does not count.
  write(join(root, 'apps/website/.next/BUILD_ID'), HASH);
  const fake = fakeDocker(root);
  const ran = plxCi(join(root, 'apps', 'website'), ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /\.next\/standalone holds no apps\/website\/\.next\/BUILD_ID/);
  assert.deepEqual(fake.calls(), []);
});

test('a machine of another platform than Linux x64 is refused before any build, in one line', () => {
  const { root } = checkout();
  const fake = fakeDocker(root);
  const ran = plxCi(join(root, 'apps', 'website'), ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' }, [
    'darwin',
    'arm64',
  ]);
  assert.equal(ran.status, 1);
  assert.equal(ran.stderr.trim().split('\n').length, 1, ran.stderr);
  assert.match(ran.stderr, /darwin-arm64.*linux\/amd64/);
  assert.deepEqual(builds(fake.calls()), []);
  assert.deepEqual(fake.held(), {});
});

test('Linux on another architecture than x64 is refused alike', () => {
  const { root } = checkout();
  const fake = fakeDocker(root);
  const ran = plxCi(join(root, 'apps', 'website'), ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' }, [
    'linux',
    'arm64',
  ]);
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /linux-arm64.*linux\/amd64/);
  assert.deepEqual(builds(fake.calls()), []);
  assert.deepEqual(fake.held(), {});
});

test('a run that only tags builds nothing, and so runs on any machine', () => {
  const { root, sha } = checkout();
  const fake = fakeDocker(root, { holds: [`ghcr.io/acme/website:build-${HASH}`] });
  const ran = plxCi(join(root, 'apps', 'website'), ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' }, [
    'darwin',
    'arm64',
  ]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, `ghcr.io/acme/website:${sha} (tagged)\n`);
  assert.deepEqual(builds(fake.calls()), []);
});

test('a refused login is an error, never a missing image', () => {
  const { root } = checkout();
  const fake = fakeDocker(root, {
    fails:
      'ERROR: failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://ghcr.io/token?scope=repository%3Aacme%2Fwebsite%3Apull&service=ghcr.io: 401 Unauthorized',
  });
  const ran = plxCi(join(root, 'apps', 'website'), ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /could not look up ghcr\.io\/acme\/website:build-0f2a3f35123dfd73: .*401/s);
  assert.deepEqual(builds(fake.calls()), []);
});

test('any other answer of the registry is an error too, though its text says “found” in another sense', () => {
  const { root } = checkout();
  const ref = `registry.example/foundation/website:build-${HASH}`;
  const fake = fakeDocker(root, {
    fails: `ERROR: unexpected status from HEAD request to https://registry.example/v2/foundation/website/manifests/build-${HASH}: 500 Internal Server Error`,
  });
  const ran = plxCi(join(root, 'apps', 'website'), ['image'], fake.bin, {
    IMAGE_PREFIX: 'registry.example/foundation',
  });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, new RegExp(`could not look up ${ref}: .*500 Internal Server Error`, 's'));
  assert.deepEqual(
    fake.calls().map((c) => c.args.slice(0, 3)),
    [['buildx', 'imagetools', 'inspect']],
  );
  assert.deepEqual(fake.held(), {});
});

test('an app with a Dockerfile of its own builds from a pruned context, with its key and the npmrc as secrets', () => {
  const { root, sha } = checkout();
  const fake = fakeDocker(root);
  const env = {
    GITHUB_REPOSITORY: 'acme/web',
    NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: KEY,
    NPM_CONFIG_USERCONFIG: '/run/npmrc',
  };
  // On any machine: the Dockerfile builds the app itself, for linux/amd64.
  const ran = plxCi(join(root, 'apps', 'solver'), ['image', '--pruned'], fake.bin, env, ['darwin', 'arm64']);
  assert.equal(ran.status, 0, ran.stderr);
  const calls = fake.calls();
  const [build] = builds(calls);
  const args = build?.args ?? [];
  const out = dirname(args[2] ?? '');
  assert.equal(args[2], join(out, 'full'));
  assert.deepEqual(args.slice(3, 5), ['--file', join(out, 'full', 'apps', 'solver', 'Dockerfile')]);
  assert.deepEqual(flagged(args, '--build-arg'), ['APP=solver', `BUILD_HASH=${SOLVER}`]);
  assert.deepEqual(flagged(args, '--secret'), [
    'id=next-server-actions-encryption-key,env=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY',
    'id=npmrc,src=/run/npmrc',
  ]);
  assert.deepEqual(flagged(args, '--tag'), [`ghcr.io/acme/solver:build-${SOLVER}`, `ghcr.io/acme/solver:${sha}`]);
  // The key reaches the build from the environment, never on its command line.
  assert.equal(build?.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, KEY);
  assert.ok(!args.some((a) => a.includes(KEY)));
  // The context was completed to the repo root's layout, and is removed after.
  assert.ok(!existsSync(out), `${out} is left behind`);
});

test('a build from a pruned context refuses without the key; a tag needs none', () => {
  const { root } = checkout();
  const fake = fakeDocker(root);
  const solver = join(root, 'apps', 'solver');
  const ran = plxCi(solver, ['image', '--pruned'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' });
  assert.equal(ran.status, 2);
  assert.match(ran.stderr, /NEXT_SERVER_ACTIONS_ENCRYPTION_KEY is empty/);
  assert.deepEqual(builds(fake.calls()), []);
  const there = fakeDocker(join(root, 'there'), { holds: [`ghcr.io/acme/solver:build-${SOLVER}`] });
  assert.equal(plxCi(solver, ['image', '--pruned'], there.bin, { GITHUB_REPOSITORY: 'acme/web' }).status, 0);
});

test('it runs in an app’s directory or at the checkout’s root, and nowhere else', () => {
  const { root } = checkout();
  mkdirSync(join(root, 'packages', 'util'), { recursive: true });
  const fake = fakeDocker(root);
  const ran = plxCi(join(root, 'packages', 'util'), ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' });
  assert.equal(ran.status, 2);
  assert.match(ran.stderr, /apps\/<app>.*root/);
  assert.deepEqual(fake.calls(), []);
});

const ROOT_ENV = { GITHUB_REPOSITORY: 'acme/web', NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: KEY };

test('at the root, one app changed and one not: the changed one is built and the other gets the commit’s tag', () => {
  const { root, sha } = checkout();
  const fake = fakeDocker(root, { holds: [`ghcr.io/acme/website:build-${HASH}`] });
  const ran = plxCi(root, ['--json', 'image'], fake.bin, ROOT_ENV);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), [
    {
      app: 'solver',
      image: `ghcr.io/acme/solver:${sha}`,
      built: true,
      tags: [`build-${SOLVER}`, sha],
      digest: 'sha256:built',
    },
    { app: 'website', image: `ghcr.io/acme/website:${sha}`, built: false, tags: [`build-${HASH}`, sha] },
  ]);
  assert.equal(builds(fake.calls()).length, 1);
  // Every app of the repo resolves under the commit.
  const held = fake.held();
  assert.equal(held[`ghcr.io/acme/website:${sha}`], held[`ghcr.io/acme/website:build-${HASH}`]);
  assert.equal(held[`ghcr.io/acme/solver:${sha}`], 'sha256:built');
});

test('at the root, no app changed: every app is tagged and nothing is built, on any machine', () => {
  const { root, sha } = checkout();
  const fake = fakeDocker(root, {
    holds: [`ghcr.io/acme/website:build-${HASH}`, `ghcr.io/acme/solver:build-${SOLVER}`],
  });
  const ran = plxCi(root, ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' }, ['darwin', 'arm64']);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, `ghcr.io/acme/solver:${sha} (tagged)\nghcr.io/acme/website:${sha} (tagged)\n`);
  assert.deepEqual(builds(fake.calls()), []);
  assert.ok(`ghcr.io/acme/solver:${sha}` in fake.held() && `ghcr.io/acme/website:${sha}` in fake.held());
});

test('a repo without apps does nothing and passes', () => {
  const root = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(root);
  write(join(root, 'package.json'), '{}');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const fake = fakeDocker(root);
  const ran = plxCi(root, ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /no app/);
  assert.deepEqual(fake.calls(), []);
});

test('an app whose Dockerfile is still in docker/ is no app: at the root it is not found, in its directory it is refused', () => {
  const { root } = checkout();
  mkdirSync(join(root, 'apps/website/docker'));
  renameSync(join(root, 'apps/website/Dockerfile'), join(root, 'apps/website/docker/Dockerfile'));
  const fake = fakeDocker(root, {
    holds: [`ghcr.io/acme/website:build-${HASH}`, `ghcr.io/acme/solver:build-${SOLVER}`],
  });
  const all = plxCi(root, ['--json', 'image'], fake.bin, ROOT_ENV);
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual(
    (JSON.parse(all.stdout) as { app: string }[]).map((i) => i.app),
    ['solver'],
  );
  const one = plxCi(join(root, 'apps', 'website'), ['image'], fake.bin, ROOT_ENV);
  assert.equal(one.status, 2);
  assert.match(one.stderr, /website is no app.*apps\/website\/Dockerfile/);
});

const pushed = (calls: Call[]) => calls.filter((c) => c.args[1] === 'build' || c.args[2] === 'create');

test('at the root, a key missing for a pruned app is refused before any image is made, and names the app', () => {
  const { root } = checkout();
  // An app of output mode that comes before the pruned one, so that it would be pushed first.
  write(join(root, 'apps/alpha/package.json'), JSON.stringify({ name: '@acme/alpha' }));
  write(join(root, 'apps/alpha/Dockerfile'), 'FROM scratch\n');
  write(join(root, 'apps/alpha/.next/standalone/apps/alpha/.next/BUILD_ID'), HASH);
  const fake = fakeDocker(root);
  const ran = plxCi(root, ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' });
  assert.equal(ran.status, 2);
  assert.match(ran.stderr, /apps\/solver.*NEXT_SERVER_ACTIONS_ENCRYPTION_KEY is empty/);
  assert.deepEqual(pushed(fake.calls()), []);
  assert.deepEqual(fake.held(), {});
});

test('at the root, no key is needed for a pruned app whose image the registry holds', () => {
  const { root } = checkout();
  const fake = fakeDocker(root, {
    holds: [`ghcr.io/acme/solver:build-${SOLVER}`, `ghcr.io/acme/website:build-${HASH}`],
  });
  const ran = plxCi(root, ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(builds(fake.calls()), []);
});

test('at the root, an app without a build hash is named, and nothing is made before it is found', () => {
  const { root } = checkout();
  rmSync(join(root, 'apps/solver/.next/BUILD_ID'));
  const fake = fakeDocker(root);
  const ran = plxCi(root, ['image'], fake.bin, ROOT_ENV);
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /apps\/solver.*BUILD_ID/);
  assert.deepEqual(pushed(fake.calls()), []);
});

test('at the root, a pruned app without a package.json is named', () => {
  const { root } = checkout();
  rmSync(join(root, 'apps/solver/package.json'));
  const fake = fakeDocker(root, { holds: [`ghcr.io/acme/website:build-${HASH}`] });
  const ran = plxCi(root, ['image'], fake.bin, ROOT_ENV);
  assert.equal(ran.status, 2);
  assert.match(ran.stderr, /apps\/solver\/package\.json/);
  assert.deepEqual(builds(fake.calls()), []);
});

test('a checkout whose own path ends in apps/<name> is still the root', () => {
  const { root } = checkout();
  const base = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(base);
  mkdirSync(join(base, 'apps'));
  const moved = join(base, 'apps', 'myrepo');
  renameSync(root, moved);
  const fake = fakeDocker(base, {
    holds: [`ghcr.io/acme/website:build-${HASH}`, `ghcr.io/acme/solver:build-${SOLVER}`],
  });
  const ran = plxCi(moved, ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim().split('\n').length, 2);
});

test('--pruned names one app’s mode and is refused at the root', () => {
  const { root } = checkout();
  const fake = fakeDocker(root);
  const ran = plxCi(root, ['image', '--pruned'], fake.bin, ROOT_ENV);
  assert.equal(ran.status, 2);
  assert.match(ran.stderr, /--pruned/);
  assert.deepEqual(fake.calls(), []);
});

test('outside a checkout it is a usage error, at a would-be root and in a would-be app directory', () => {
  const base = mkdtempSync(join(tmpdir(), 'plx-ci-image-'));
  dirs.push(base);
  write(join(base, 'apps/shop/Dockerfile'), 'FROM scratch\n');
  const fake = fakeDocker(base);
  for (const cwd of [base, join(base, 'apps', 'shop')]) {
    const ran = plxCi(cwd, ['image'], fake.bin, { GITHUB_REPOSITORY: 'acme/web' });
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /checkout/);
  }
  assert.deepEqual(fake.calls(), []);
});
