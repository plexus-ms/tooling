import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from './context.ts';
import { loadStacks } from './stacks.ts';
import { fakeIo, type Tree } from './testing/fakeIo.ts';

const compose = (image = 'ghcr.io/acme/shop:${PLEXUS_TAG}') => `services:\n  web:\n    image: ${image}\n`;
const marker = (profile = 'stateless') => `---\nprofile: ${profile}\n---\n\nA stack.\n`;

/** The loader over an in-memory repo at /work/shop. */
const load = (tree: Tree, name?: string) =>
  loadStacks(new Context({}, fakeIo({ work: { shop: tree } })), '/work/shop', name);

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

test('the repo name given stands in for the directory name', async () => {
  const repo = await load({ stack: { 'compose.yaml': compose() } }, 'acme-shop');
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
    stack: { 'compose.yaml': compose() },
    stacks: { a: { 'compose.yaml': compose() }, b: { 'compose.yaml': compose() } },
  });
  assert.deepEqual(codes(repo), ['both-layouts']);
  assert.equal(repo.stacks.length, 3);
});

test('exactly one directory under stacks/ is a problem; none and two are not', async () => {
  const lone = await load({ stacks: { a: { 'compose.yaml': compose() } } });
  assert.deepEqual(codes(lone), ['lone-stack-directory']);
  assert.match(lone.problems[0]?.message ?? '', /stacks\/a/);
  assert.deepEqual(codes(await load({ stacks: {} })), []);
  const files = await load({ stacks: { 'README.md': 'x' } });
  assert.deepEqual(codes(files), []);
});

test('a stack directory without compose.yaml is a problem naming the stack', async () => {
  const repo = await load({ stacks: { a: { 'compose.yaml': compose() }, b: { 'PLEXUS.md': marker() } } });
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
    const repo = await load({ stacks: { [bad]: { 'compose.yaml': compose() }, ok: { 'compose.yaml': compose() } } });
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
  const repo = await load({ stack: { 'compose.yaml': compose() } }, 'Not Valid');
  assert.deepEqual(codes(repo), ['bad-name']);
});
