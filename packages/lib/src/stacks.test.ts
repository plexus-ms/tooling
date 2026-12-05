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
