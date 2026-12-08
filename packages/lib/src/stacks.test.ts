import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from './context.ts';
import { loadStacks } from './stacks.ts';
import { fakeIo, link, type Tree } from './testing/fakeIo.ts';

const compose = (image = 'ghcr.io/acme/shop:${PLEXUS_TAG}') => `services:\n  web:\n    image: ${image}\n`;
const marker = (profile = 'stateless') => `---\nprofile: ${profile}\n---\n\nA stack.\n`;

/** The root marker of a repo that names itself `shop`. */
const named = (repo = 'shop') => `---\nrepo: ${repo}\n---\n\nA repo.\n`;

/** The loader over an in-memory repo at /work/shop, whose root marker is `rootMarker`, or absent when that is null. */
const load = (tree: Tree, rootMarker: string | null = named()) =>
  loadStacks(
    new Context({}, fakeIo({ work: { shop: rootMarker === null ? tree : { 'PLEXUS.md': rootMarker, ...tree } } })),
    '/work/shop',
  );

test('a repo with stack/compose.yaml has one stack, named after the repo', async () => {
  const repo = await load({
    stack: { 'compose.yaml': compose(), 'PLEXUS.md': marker('stateful') },
    apps: { shop: { Dockerfile: 'FROM scratch\n' } },
  });
  assert.equal(repo.name, 'shop');
  assert.equal(repo.stacks.length, 1);
  const [stack] = repo.stacks;
  assert.equal(stack?.name, 'shop');
  assert.equal(stack?.dir, '/work/shop/stack');
  assert.equal(stack?.compose, '/work/shop/stack/compose.yaml');
  assert.equal(stack?.dev, false);
  assert.deepEqual(stack?.marker, { profile: 'stateful' });
  assert.deepEqual(repo.problems, []);
});

test('the repo is named by the `repo` key of its root marker, never by its directory', async () => {
  const repo = await load({ stack: { 'compose.yaml': compose('postgres:16') } }, named('acme-shop'));
  assert.equal(repo.name, 'acme-shop');
  assert.equal(repo.stacks[0]?.name, 'acme-shop');
  assert.deepEqual(repo.problems, []);
});

test('a repo with stack/ and no `repo` key in its root marker has a problem, no stack for stack/ and no name', async () => {
  for (const root of [
    null,
    '---\ntemplates: []\n---\n',
    '---\nrepo: 3\n---\n',
    '---\nrepo: ""\n---\n',
    '---\na: [\n---\n',
  ]) {
    const repo = await load({ stack: { 'compose.yaml': compose('postgres:16') } }, root);
    assert.deepEqual(codes(repo), ['no-repo-name'], String(root));
    assert.equal(repo.name, undefined);
    assert.deepEqual(repo.stacks, []);
    assert.match(repo.problems[0]?.message ?? '', /repo/);
  }
});

test('a `repo` key that is there and is no name is said to be no name, not to be missing', async () => {
  for (const key of ['""', '42', '[a]', '{}']) {
    const repo = await load({ stack: { 'compose.yaml': compose('postgres:16') } }, `---\nrepo: ${key}\n---\n`);
    assert.deepEqual(codes(repo), ['no-repo-name'], key);
    assert.match(
      repo.problems[0]?.message ?? '',
      /`repo` key of the root PLEXUS\.md is not a name, a non-empty string; set `repo` in the root PLEXUS\.md to the repo's name$/,
      key,
    );
  }
  const absent = await load({ stack: { 'compose.yaml': compose('postgres:16') } }, null);
  assert.match(
    absent.problems[0]?.message ?? '',
    /has no `repo` key naming it; set `repo` in the root PLEXUS\.md to the repo's name$/,
  );
});

test('the registry prefixes of the repo are those of the images that carry the tag variable, in every stack', async () => {
  const repo = await load({
    apps: { shop: dockerfile },
    stacks: {
      a: {
        'compose.yaml':
          'services:\n  w:\n    image: ghcr.io/acme/shop:${PLEXUS_TAG}\n  r:\n    image: docker.io/library/redis:8\n',
      },
      b: { 'compose.yaml': 'services:\n  w:\n    image: ghcr.io/other/shop:${PLEXUS_TAG:?set}\n' },
    },
  });
  assert.deepEqual(repo.prefixes, ['ghcr.io/acme', 'ghcr.io/other']);
  assert.deepEqual((await load({ packages: {} })).prefixes, []);
});

test('an app that no stack uses is named in its problem', async () => {
  const repo = await load({ apps: { shop: dockerfile, mailer: dockerfile }, stack: { 'compose.yaml': compose() } });
  assert.deepEqual(
    repo.problems.map((p) => [p.code, p.app]),
    [['unused-app', 'mailer']],
  );
});

test('stacks of a repo with stack/ and stacks/ are still read where stack/ cannot be named', async () => {
  const repo = await load(
    {
      stack: { 'compose.yaml': compose('postgres:16') },
      stacks: { a: { 'compose.yaml': compose('postgres:16') }, b: { 'compose.yaml': compose('postgres:16') } },
    },
    null,
  );
  assert.deepEqual(codes(repo), ['both-layouts', 'no-repo-name']);
  assert.deepEqual(
    repo.stacks.map((s) => s.name),
    ['a', 'b'],
  );
});

test('a repo with stacks/ or with no stack needs no `repo` key; one that has it is named by it', async () => {
  const several = {
    stacks: { a: { 'compose.yaml': compose('postgres:16') }, b: { 'compose.yaml': compose('postgres:16') } },
  };
  for (const tree of [several, { packages: {} }, {}]) {
    const repo = await load(tree, null);
    assert.deepEqual(repo.problems, []);
    assert.equal(repo.name, undefined);
  }
  assert.equal((await load(several)).name, 'shop');
});

test('the directory of the checkout names nothing: a repo in another directory has the name its marker gives', async () => {
  const tree = { other: { 'PLEXUS.md': named('acme-shop'), stack: { 'compose.yaml': compose('postgres:16') } } };
  const repo = await loadStacks(new Context({}, fakeIo(tree)), '/other');
  assert.equal(repo.name, 'acme-shop');
  assert.equal(repo.stacks[0]?.name, 'acme-shop');
});

test('a repo with stacks/<name>/compose.yaml has one stack per directory, named after it, in name order', async () => {
  const repo = await load({
    stacks: {
      b: { 'compose.yaml': compose('postgres:16'), 'compose.dev.yaml': 'services: {}\n', 'PLEXUS.md': marker() },
      a: { 'compose.yaml': compose('postgres:16') },
    },
  });
  assert.deepEqual(
    repo.stacks.map((s) => [s.name, s.dir, s.dev, s.marker]),
    [
      ['a', '/work/shop/stacks/a', false, undefined],
      ['b', '/work/shop/stacks/b', true, { profile: 'stateless' }],
    ],
  );
  assert.deepEqual(repo.problems, []);
});

test('a repo with neither layout has no stacks and no problem', async () => {
  const repo = await load({ packages: {} });
  assert.deepEqual(repo.stacks, []);
  assert.deepEqual(repo.problems, []);
});

const codes = (repo: { problems: { code: string }[] }) => repo.problems.map((p) => p.code);

test('stack/ together with stacks/ is a problem, reported without throwing; both layouts are still read', async () => {
  const repo = await load({
    stack: { 'compose.yaml': compose('postgres:16') },
    stacks: { a: { 'compose.yaml': compose('postgres:16') }, b: { 'compose.yaml': compose('postgres:16') } },
  });
  assert.deepEqual(codes(repo), ['both-layouts']);
  assert.equal(repo.stacks.length, 3);
});

test('stack/ together with a stacks/ of exactly one directory is still both-layouts; both stacks are read', async () => {
  const repo = await load({
    stack: { 'compose.yaml': compose('postgres:16') },
    stacks: { a: { 'compose.yaml': compose('postgres:16') } },
  });
  assert.deepEqual(codes(repo), ['both-layouts']);
  assert.equal(repo.stacks.length, 2);
});

test('stack/ together with a stacks/ that holds only files is still both-layouts', async () => {
  const repo = await load({ stack: { 'compose.yaml': compose('postgres:16') }, stacks: { 'README.md': 'x' } });
  assert.deepEqual(codes(repo), ['both-layouts']);
  assert.equal(repo.stacks.length, 1);
});

test('exactly one directory under stacks/ is a stack named after it, and no problem; an empty stacks/ or one of files alone is no stack and no problem', async () => {
  const lone = await load({ stacks: { a: { 'compose.yaml': compose('postgres:16') } } });
  assert.deepEqual(codes(lone), []);
  assert.deepEqual(
    lone.stacks.map((s) => s.name),
    ['a'],
  );
  const empty = await load({ stacks: {} });
  assert.deepEqual(codes(empty), []);
  assert.deepEqual(empty.stacks, []);
  const files = await load({ stacks: { 'README.md': 'x' } });
  assert.deepEqual(codes(files), []);
  assert.deepEqual(files.stacks, []);
});

test('a stack directory without compose.yaml is a problem naming the stack', async () => {
  const repo = await load({ stacks: { a: { 'compose.yaml': compose('postgres:16') }, b: { 'PLEXUS.md': marker() } } });
  assert.deepEqual(codes(repo), ['no-compose']);
  assert.match(repo.problems[0]?.message ?? '', /stacks\/b/);
  assert.equal(repo.problems[0]?.stack, 'b');
  assert.deepEqual(
    repo.stacks.map((s) => s.name),
    ['a', 'b'],
  );
});

test('a stack name that is not a Compose project name is a problem', async () => {
  const names = ['Upper', '-lead', 'has space', 'dot.ed', '_x'];
  for (const bad of names) {
    const repo = await load({
      stacks: { [bad]: { 'compose.yaml': compose('postgres:16') }, ok: { 'compose.yaml': compose('postgres:16') } },
    });
    assert.deepEqual(codes(repo), ['bad-name'], bad);
    assert.equal(repo.problems[0]?.stack, bad);
  }
  assert.deepEqual(
    codes(
      await load({ stacks: { 'a-1_b': {}, c2: {} } }).then((r) => ({
        problems: r.problems.filter((p) => p.code === 'bad-name'),
      })),
    ),
    [],
  );
  const repo = await load({ stack: { 'compose.yaml': compose('postgres:16') } }, named('Not Valid'));
  assert.deepEqual(codes(repo), ['bad-name']);
});

const dockerfile = { Dockerfile: 'FROM scratch\n' };

const SHOP = `services:
  web:
    image: ghcr.io/acme/shop:\${PLEXUS_TAG}
  worker:
    image: ghcr.io/acme/shop-worker:\${PLEXUS_TAG}
  migrate:
    image: ghcr.io/acme/shop:\${PLEXUS_TAG}
  db:
    image: postgres:16
  cache:
    image: docker.io/library/redis@sha256:abc
  tools:
    build: .
`;

test('the apps of a repo are the directories under apps/ that have a Dockerfile', async () => {
  const repo = await load({
    apps: { shop: dockerfile, 'shop-worker': dockerfile, docs: { 'README.md': 'x' }, 'NOTES.md': 'x' },
    stack: { 'compose.yaml': SHOP },
  });
  assert.deepEqual(repo.apps, ['shop', 'shop-worker']);
});

test('a service whose image is an app with the tag variable uses that app, by image name', async () => {
  const repo = await load({
    apps: { shop: dockerfile, 'shop-worker': dockerfile },
    stack: { 'compose.yaml': SHOP },
  });
  assert.deepEqual(repo.stacks[0]?.apps, [
    { service: 'web', app: 'shop' },
    { service: 'worker', app: 'shop-worker' },
    { service: 'migrate', app: 'shop' },
  ]);
  assert.deepEqual(repo.problems, []);
});

test('a service whose image is pinned literally is a pin, with or without a registry, by tag or digest', async () => {
  const repo = await load({
    apps: { shop: dockerfile, 'shop-worker': dockerfile },
    stack: { 'compose.yaml': SHOP },
  });
  assert.deepEqual(repo.stacks[0]?.pinned, [
    { service: 'db', image: 'postgres:16' },
    { service: 'cache', image: 'docker.io/library/redis@sha256:abc' },
  ]);
});

test('an image read through extends, an anchor and a merge key is the service its own', async () => {
  const repo = await load({
    apps: { shop: dockerfile },
    stack: {
      'compose.yaml':
        'services:\n  base: &base\n    image: ghcr.io/acme/shop:${PLEXUS_TAG}\n  web:\n    extends: base\n  api:\n    <<: *base\n    command: serve\n',
    },
  });
  assert.deepEqual(repo.stacks[0]?.apps, [
    { service: 'base', app: 'shop' },
    { service: 'web', app: 'shop' },
    { service: 'api', app: 'shop' },
  ]);
});

test('a compose file that is not YAML is a problem naming the stack, and the stack has no services', async () => {
  const repo = await load({ stack: { 'compose.yaml': 'services: [\n' } });
  assert.deepEqual(codes(repo), ['bad-compose']);
  assert.deepEqual(repo.stacks[0]?.apps, []);
  assert.deepEqual(repo.stacks[0]?.pinned, []);
});

test('an app that no stack uses is a problem naming it', async () => {
  const repo = await load({
    apps: { shop: dockerfile, 'shop-worker': dockerfile, mailer: dockerfile },
    stacks: {
      a: { 'compose.yaml': compose() },
      b: { 'compose.yaml': 'services:\n  w:\n    image: ghcr.io/acme/shop-worker:${PLEXUS_TAG}\n' },
    },
  });
  assert.deepEqual(codes(repo), ['unused-app']);
  assert.match(repo.problems[0]?.message ?? '', /mailer/);
});

test('a repo with apps and no stack has every app unused', async () => {
  const repo = await load({ apps: { shop: dockerfile } });
  assert.deepEqual(codes(repo), ['unused-app']);
});

test('a service that names an image of the repo registry prefix for which no app exists is a problem', async () => {
  const repo = await load({
    apps: { shop: dockerfile },
    stacks: {
      a: { 'compose.yaml': compose() },
      b: {
        'compose.yaml':
          'services:\n  x:\n    image: ghcr.io/acme/ghost:${PLEXUS_TAG}\n  y:\n    image: ghcr.io/acme/old:1.0\n  z:\n    image: ghcr.io/other/tool:1.0\n  p:\n    image: postgres:16\n',
      },
    },
  });
  assert.deepEqual(codes(repo), ['unknown-app', 'unknown-app']);
  assert.deepEqual(
    repo.problems.map((p) => [p.stack, /ghost|old/.exec(p.message)?.[0]]),
    [
      ['b', 'ghost'],
      ['b', 'old'],
    ],
  );
  assert.deepEqual(
    repo.stacks[1]?.pinned.map((p) => p.service),
    ['y', 'z', 'p'],
  );
});

test('a service whose image carries the tag variable and names no app is unknown, whatever its registry path', async () => {
  const repo = await load({
    apps: { shop: dockerfile },
    stack: {
      'compose.yaml':
        'services:\n  web:\n    image: ghcr.io/acme/shop:${PLEXUS_TAG}\n  g:\n    image: ghost:${PLEXUS_TAG}\n  h:\n    image: ghcr.io/elsewhere/ghoul:${PLEXUS_TAG}\n',
    },
  });
  assert.deepEqual(codes(repo), ['unknown-app', 'unknown-app']);
  assert.deepEqual(
    repo.problems.map((p) => /ghost|ghoul/.exec(p.message)?.[0]),
    ['ghost', 'ghoul'],
  );
  assert.deepEqual(repo.stacks[0]?.apps, [{ service: 'web', app: 'shop' }]);
  assert.deepEqual(repo.stacks[0]?.pinned, []);
});

test('a pinned image of a third party in another registry is no problem beside an app image', async () => {
  const repo = await load({
    apps: { shop: dockerfile },
    stack: {
      'compose.yaml':
        'services:\n  web:\n    image: ghcr.io/acme/shop:${PLEXUS_TAG}\n  t:\n    image: ghcr.io/other/tool:1.0\n',
    },
  });
  assert.deepEqual(repo.problems, []);
  assert.deepEqual(repo.stacks[0]?.pinned, [{ service: 't', image: 'ghcr.io/other/tool:1.0' }]);
});

test('a tag other than exactly the tag variable is a literal pin', async () => {
  const repo = await load({
    apps: { shop: dockerfile },
    stack: {
      'compose.yaml':
        'services:\n  web:\n    image: ghcr.io/acme/shop:${PLEXUS_TAG}\n  w:\n    image: ghcr.io/acme/shop:${PLEXUS_TAG:-dev}\n',
    },
  });
  assert.deepEqual(repo.stacks[0]?.pinned, [{ service: 'w', image: 'ghcr.io/acme/shop:${PLEXUS_TAG:-dev}' }]);
  assert.deepEqual(repo.stacks[0]?.apps, [{ service: 'web', app: 'shop' }]);
});

test('the tag variable with an error message, however spelled, is the tag variable', async () => {
  const repo = await load({
    apps: { shop: dockerfile, 'shop-worker': dockerfile },
    stack: {
      'compose.yaml':
        'services:\n  web:\n    image: ghcr.io/acme/shop:${PLEXUS_TAG:?set by the deploy}\n  w:\n    image: ghcr.io/acme/shop-worker:${PLEXUS_TAG:?see docs/a}\n  m:\n    image: ghcr.io/acme/shop:${PLEXUS_TAG:?}\n  d:\n    image: ghcr.io/acme/shop:${PLEXUS_TAG:-dev}\n  g:\n    image: ghcr.io/acme/ghost:${PLEXUS_TAG:?set}\n',
    },
  });
  assert.deepEqual(repo.stacks[0]?.apps, [
    { service: 'web', app: 'shop' },
    { service: 'w', app: 'shop-worker' },
    { service: 'm', app: 'shop' },
  ]);
  assert.deepEqual(repo.stacks[0]?.pinned, [{ service: 'd', image: 'ghcr.io/acme/shop:${PLEXUS_TAG:-dev}' }]);
  assert.deepEqual(codes(repo), ['unknown-app']);
  assert.match(repo.problems[0]?.message ?? '', /ghost/);
});

test('a relative root gives absolute paths and an absolute root', async () => {
  let tree: Tree = { rel: { shop: { 'PLEXUS.md': named(), stack: { 'compose.yaml': compose('postgres:16') } } } };
  for (const part of process.cwd().split('/').filter(Boolean).reverse()) tree = { [part]: tree };
  const repo = await loadStacks(new Context({}, fakeIo(tree)), 'rel/shop');
  assert.equal(repo.root, `${process.cwd()}/rel/shop`);
  assert.equal(repo.name, 'shop');
  assert.equal(repo.stacks[0]?.dir, `${process.cwd()}/rel/shop/stack`);
  assert.equal(repo.stacks[0]?.compose, `${process.cwd()}/rel/shop/stack/compose.yaml`);
});

test('a PLEXUS.md whose frontmatter cannot be parsed leaves the marker absent and throws nothing', async () => {
  const repo = await load({ stack: { 'compose.yaml': compose('postgres:16'), 'PLEXUS.md': '---\na: [\n---\n' } });
  assert.equal(repo.stacks[0]?.marker, undefined);
  assert.deepEqual(repo.problems, []);
});

test("the package's index exports the loader and no longer the special service name", async () => {
  const index = await import('./index.ts');
  assert.equal(typeof index.loadStacks, 'function');
  assert.equal('APP_SERVICE' in index, false);
});

// --- environments --------------------------------------------------------------

/** The environments of the one stack of a repo whose stack/ holds `files`. */
const environmentsOf = async (files: Tree) => {
  const repo = await load({ stack: { 'compose.yaml': compose(), ...files }, apps: { shop: dockerfile } });
  return repo.stacks[0]?.environments ?? [];
};

test("a stack's environments are its `<name>.yaml` files but the compose files, by name, parsed into host, hostname, env and secrets", async () => {
  const environments = await environmentsOf({
    'staging.yaml': 'host: 192.0.2.2\nenv:\n  MODE: staging\n  RETRIES: "3"\n  DEBUG: "true"\n',
    'production.yaml':
      'host: 192.0.2.1\nhostname: shop.example.com\nenv:\n  MODE: production\nsecrets:\n  TOKEN: op://acme/shop/token\n',
    'compose.dev.yaml': 'services: {}\n',
    'PLEXUS.md': marker(),
    'notes.txt': 'x',
  });
  assert.deepEqual(environments, [
    {
      name: 'production',
      file: '/work/shop/stack/production.yaml',
      host: '192.0.2.1',
      target: { address: '192.0.2.1' },
      hostname: 'shop.example.com',
      env: { MODE: 'production' },
      secrets: { TOKEN: 'op://acme/shop/token' },
      refused: { env: [], secrets: [] },
      invalid: [],
      unread: false,
      problems: [],
    },
    {
      name: 'staging',
      file: '/work/shop/stack/staging.yaml',
      host: '192.0.2.2',
      target: { address: '192.0.2.2' },
      env: { MODE: 'staging', RETRIES: '3', DEBUG: 'true' },
      secrets: {},
      refused: { env: [], secrets: [] },
      invalid: [],
      unread: false,
      problems: [],
    },
  ]);
});

test('a stack without environment files has no environments, and the loader reports no problem', async () => {
  const repo = await load({ stack: { 'compose.yaml': compose() }, apps: { shop: dockerfile } });
  assert.deepEqual(repo.stacks[0]?.environments, []);
  assert.deepEqual(repo.problems, []);
});

test('each stack of several has the environments of its own directory', async () => {
  const repo = await load({
    apps: { shop: dockerfile },
    stacks: {
      a: { 'compose.yaml': compose(), 'staging.yaml': 'host: 192.0.2.1\n' },
      b: { 'compose.yaml': compose('postgres:16'), 'production.yaml': 'host: 192.0.2.2\n' },
    },
  });
  assert.deepEqual(
    repo.stacks.map((s) => s.environments.map((e) => e.name)),
    [['staging'], ['production']],
  );
});

test('a directory named like an environment file is no environment', async () => {
  assert.deepEqual(await environmentsOf({ 'staging.yaml': { 'host.yaml': 'x' } }), []);
});

test('an environment file that cannot be used says why in its own problems, one line per bad value, and is still returned', async () => {
  const cases: [string, string, RegExp][] = [
    ['staging', 'host: 192.0.2.1\nport: 1\n', /staging\.yaml: unknown key `port`/],
    ['staging', 'hostname: shop.example.com\n', /staging\.yaml: has no `host`/],
    ['staging', 'host: ""\n', /staging\.yaml: `host` is not a non-empty string/],
    ['staging', 'host: 3\n', /`host` is not a non-empty string/],
    ['staging', 'host: 192.0.2.1\nhostname: 3\n', /`hostname` is not a non-empty string/],
    ['staging', 'host: 192.0.2.1\nsecrets:\n  TOKEN: plain\n', /`secrets` `TOKEN` is no `op:\/\/` pointer/],
    ['staging', 'host: 192.0.2.1\nsecrets:\n  TOKEN: 3\n', /`secrets` `TOKEN` is no `op:\/\/` pointer/],
    ['staging', 'host: 192.0.2.1\nenv: [a]\n', /`env` is not a map/],
    ['staging', 'host: 192.0.2.1\nsecrets: x\n', /`secrets` is not a map/],
    [
      'staging',
      'host: 192.0.2.1\nenv:\n  A: x\nsecrets:\n  A: op://a/b/c\n',
      /`A` is listed under both `env` and `secrets`/,
    ],
    ['staging', 'host: 192.0.2.1\nenv:\n  PLEXUS_TAG: x\n', /`PLEXUS_TAG` is supplied by the platform; remove it/],
    [
      'staging',
      'host: 192.0.2.1\nsecrets:\n  PLEXUS_COMMIT_SHA: op://a/b/c\n',
      /`PLEXUS_COMMIT_SHA` is under the reserved prefix `PLEXUS_`; remove it/,
    ],
    [
      'staging',
      'host: 192.0.2.1\nenv:\n  COMPOSE_PROJECT_NAME: x\n',
      /`COMPOSE_PROJECT_NAME` is supplied by the platform/,
    ],
    [
      'staging',
      'host: 192.0.2.1\nenv:\n  PLEXUS_LOOPBACK_PORT: x\n',
      /`PLEXUS_LOOPBACK_PORT` is supplied by the platform/,
    ],
    [
      'staging',
      'host: 192.0.2.1\nenv:\n  PLEXUS_OWN: x\n',
      /`PLEXUS_OWN` is under the reserved prefix `PLEXUS_`; remove it/,
    ],
    [
      'staging',
      'host: 192.0.2.1\nsecrets:\n  PLEXUS_OWN: op://a/b/c\n',
      /`PLEXUS_OWN` is under the reserved prefix `PLEXUS_`; remove it/,
    ],
    ['Staging', 'host: 192.0.2.1\n', /one lowercase word/],
    ['pre-prod', 'host: 192.0.2.1\n', /one lowercase word/],
    ['stage2', 'host: 192.0.2.1\n', /one lowercase word/],
    ['a.b', 'host: 192.0.2.1\n', /one lowercase word/],
  ];
  for (const [name, text, problem] of cases) {
    const [environment, ...rest] = await environmentsOf({ [`${name}.yaml`]: text });
    assert.equal(rest.length, 0, text);
    assert.equal(environment?.name, name, text);
    assert.equal(environment?.problems.length, 1, `${text}: ${environment?.problems.join('; ')}`);
    assert.match(environment?.problems[0] ?? '', problem, text);
    assert.match(environment?.problems[0] ?? '', new RegExp(`^${name.replace('.', '\\.')}\\.yaml: `));
  }
});

test('a value under env that is no string is refused, naming the file and the key and saying to quote it, and its name stays listed', async () => {
  for (const value of ['3', 'true', '~', '{a: 1}', '[a]', '1.0']) {
    const [environment] = await environmentsOf({ 'staging.yaml': `host: 192.0.2.1\nenv:\n  KEY: ${value}\n` });
    assert.deepEqual(environment?.problems, ['staging.yaml: `env` `KEY` is not a string; quote it'], value);
    assert.deepEqual(environment?.env, {}, value);
    assert.deepEqual(environment?.refused, { env: ['KEY'], secrets: [] }, value);
    assert.equal(environment?.unread, false);
  }
});

test('a secret that is no pointer is still listed under its name, so that only its own problem is reported; a non-string one is refused but listed', async () => {
  const [plain] = await environmentsOf({ 'staging.yaml': 'host: 192.0.2.1\nsecrets:\n  TOKEN: plain\n' });
  assert.deepEqual(plain?.secrets, { TOKEN: 'plain' });
  assert.equal(plain?.problems.length, 1);
  const [number] = await environmentsOf({ 'staging.yaml': 'host: 192.0.2.1\nsecrets:\n  TOKEN: 3\n' });
  assert.deepEqual(number?.secrets, {});
  assert.deepEqual(number?.refused, { env: [], secrets: ['TOKEN'] });
  assert.equal(number?.problems.length, 1);
});

test('a file that is empty, not YAML, no map or unreadable is unread, with one problem of its own and no host problem on top', async () => {
  const cases: [string | ReturnType<typeof link>, RegExp][] = [
    ['', /^staging\.yaml: is empty; it needs a `host`$/],
    ['# nothing\n', /^staging\.yaml: is empty/],
    ['host: [\n', /^staging\.yaml: not valid YAML: /],
    ['- a\n', /^staging\.yaml: is not a map of `host`/],
    ['x', /^staging\.yaml: is not a map of `host`/],
    [link('/work/nothing'), /^staging\.yaml: could not be read: ENOENT/],
  ];
  for (const [text, problem] of cases) {
    const [environment, ...rest] = await environmentsOf({ 'staging.yaml': text });
    assert.equal(rest.length, 0);
    assert.equal(environment?.unread, true, String(text));
    assert.equal(environment?.problems.length, 1, `${text}: ${environment?.problems.join('; ')}`);
    assert.match(environment?.problems[0] ?? '', problem, String(text));
  }
});

test('a `<name>.yml` file in a stack directory is a problem of the stack, naming the file it should be, and no environment', async () => {
  const repo = await load({
    stack: { 'compose.yaml': compose(), 'production.yml': 'host: 192.0.2.1\n', 'compose.dev.yml': 'services: {}\n' },
    apps: { shop: dockerfile },
  });
  assert.deepEqual(repo.stacks[0]?.environments, []);
  assert.deepEqual(codes(repo), ['bad-environment-file', 'bad-environment-file']);
  assert.deepEqual(repo.problems.map((p) => p.message).sort(), [
    'compose.dev.yml: name it compose.dev.yaml',
    'production.yml: name it production.yaml',
  ]);
  assert.equal(repo.problems[0]?.stack, 'shop');
});

/** The environment a `host` value gives, written as a YAML scalar by JSON, which quotes whatever it holds. */
const withHost = async (host: string) =>
  (await environmentsOf({ 'staging.yaml': `host: ${JSON.stringify(host)}\n` }))[0];

test('`host` is an SSH destination, `[user@]address[:port]`, returned as written and parsed, absence being absence', async () => {
  const cases: [string, Record<string, unknown>][] = [
    ['192.0.2.1', { address: '192.0.2.1' }],
    ['shop.example.com', { address: 'shop.example.com' }],
    ['localhost', { address: 'localhost' }],
    ['a-b.c-d.example.com', { address: 'a-b.c-d.example.com' }],
    ['192.0.2.1:22', { address: '192.0.2.1', port: 22 }],
    ['255.255.255.255', { address: '255.255.255.255' }],
    ['deploy@192.0.2.10:2222', { address: '192.0.2.10', user: 'deploy', port: 2222 }],
    ['deploy@shop.example.com', { address: 'shop.example.com', user: 'deploy' }],
    ['de.ploy_1@shop.example.com:1', { address: 'shop.example.com', user: 'de.ploy_1', port: 1 }],
    ['2001:db8::1', { address: '2001:db8::1' }],
    ['::1', { address: '::1' }],
    ['deploy@2001:db8::1', { address: '2001:db8::1', user: 'deploy' }],
    ['[2001:db8::1]', { address: '2001:db8::1' }],
    ['[2001:db8::1]:2222', { address: '2001:db8::1', port: 2222 }],
    ['deploy@[2001:db8::1]:65535', { address: '2001:db8::1', user: 'deploy', port: 65535 }],
  ];
  for (const [host, target] of cases) {
    const environment = await withHost(host);
    assert.deepEqual(environment?.problems, [], host);
    assert.equal(environment?.host, host);
    assert.deepEqual(environment?.target, target, host);
  }
});

test('a `host` that is no SSH destination is one problem naming the file and showing the form, and no host', async () => {
  const bad = [
    // ssh options, in each position
    '-Jevil.example.com',
    '-oProxyCommand=x@h',
    '-u@host',
    'u@-h',
    'u@-h:22',
    'u@[-::1]',
    '-',
    '.',
    '-a.example.com',
    'a-.example.com',
    'a.-b.example.com',
    // names and numbers
    '999.999.999.999',
    '1.2.3',
    '1.2.3.4.5',
    '01.2.3.256',
    'a..b',
    'host.',
    '.host',
    // ports
    '192.0.2.1:',
    ':22',
    '192.0.2.1:0',
    '192.0.2.1:65536',
    '192.0.2.1:ab',
    '192.0.2.1:-1',
    '192.0.2.1:22:33',
    // user
    '@192.0.2.1',
    'deploy@',
    'a@b@c',
    'de ploy@192.0.2.1',
    // brackets
    '[:]',
    '[]',
    '[2001:db8::1',
    '[2001:db8::1]x',
    '[2001:db8::1]:',
    '[2001:db8::1]:ab',
    '[192.0.2.1]',
    '[shop.example.com]:22',
    '2001:db8::1]',
    // characters no name has
    '192.0.2.1 ',
    '192.0.2.1 x',
    'a b',
    'h;reboot',
    'u;x@h',
    '$(id)',
    'h$(id).example.com',
    '`id`',
    '"x',
    "'x",
    'ssh://192.0.2.1',
    '192.0.2.1/path',
    'h\\n',
  ];
  for (const host of bad) {
    const environment = await withHost(host);
    assert.equal(environment?.problems.length, 1, host);
    assert.match(
      environment?.problems[0] ?? '',
      /^staging\.yaml: `host` is not `\[user@\]address\[:port\]`.*deploy@192\.0\.2\.10:2222/,
      host,
    );
    assert.equal(environment?.host, undefined, host);
    assert.equal(environment?.target, undefined, host);
  }
});

test('a value that makes part of a file unusable is named in `invalid`, so that the comparisons leave that part out', async () => {
  const cases: [string, string][] = [
    ['hostname: ""\n', 'hostname'],
    ['hostname: 3\n', 'hostname'],
    ['env: [a]\n', 'env'],
    ['secrets: x\n', 'secrets'],
  ];
  for (const [text, key] of cases) {
    const [environment] = await environmentsOf({ 'staging.yaml': `host: 192.0.2.1\n${text}` });
    assert.deepEqual(environment?.invalid, [key], text);
    assert.equal(environment?.problems.length, 1, text);
  }
  const [fine] = await environmentsOf({ 'staging.yaml': 'host: 192.0.2.1\n' });
  assert.deepEqual(fine?.invalid, []);
});

test('a compose file whose aliases form a cycle is a bad compose file, which compose refuses too', async () => {
  const repo = await load({
    stack: { 'compose.yaml': 'x-a: &a\n  self: *a\nservices:\n  web:\n    image: ghcr.io/acme/shop:${PLEXUS_TAG}\n' },
    apps: { shop: dockerfile },
  });
  assert.ok(codes(repo).includes('bad-compose'));
  assert.match(repo.problems.find((p) => p.code === 'bad-compose')?.message ?? '', /aliases form a cycle/);
});
