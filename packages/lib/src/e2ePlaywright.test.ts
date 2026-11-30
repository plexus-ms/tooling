import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathsOf, renderBundled, textOf } from './testing/bundled.ts';

const render = (answers: Record<string, unknown> = { app: '@acme/web' }) => renderBundled(['e2e-playwright'], answers);

test('a suite is rendered as a package of its own: its Playwright configuration, its setup, a spec and its marker', async () => {
  const result = await render();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(pathsOf(result), [
    '.gitignore',
    'PLEXUS.md',
    'package.json',
    'playwright.config.ts',
    'setup.ts',
    'specs/home.spec.ts',
    'turbo.json',
  ]);
});

test('the app is required, and the error carries its help', async () => {
  const result = await renderBundled(['e2e-playwright'], {});
  assert.equal(result.errors[0]?.question, 'app');
  assert.match(result.errors[0]?.message ?? '', /package name/);
});

test('the package lists the app as a workspace dependency and has one script, e2e', async () => {
  const manifest = JSON.parse(textOf(await render({ app: '@acme/shop' }), 'package.json'));
  assert.equal(manifest.name, '@acme/shop-e2e');
  assert.equal(manifest.private, true);
  assert.deepEqual(Object.keys(manifest.scripts), ['e2e']);
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  assert.equal(dependencies['@acme/shop'], 'workspace:*');
  assert.ok(dependencies['@playwright/test'], 'Playwright');
  assert.ok(dependencies['@plexus-ms/test-postgres'], 'the throwaway PostgreSQL of a stateful app');
});

test("the spec looks for the app's name, which its page shows", async () => {
  assert.match(textOf(await render({ app: '@acme/shop' }), 'specs/home.spec.ts'), /toHaveText\('@acme\/shop'\)/);
});

test('no file imports by a relative path out of the suite, starts Next itself, or takes a running app', async () => {
  const result = await render();
  for (const path of pathsOf(result).filter((p) => p.endsWith('.ts'))) {
    const text = textOf(result, path);
    assert.doesNotMatch(text, /(from |import\(|require\()\s*['"]\.\.\//, path);
    assert.doesNotMatch(text, /next (start|dev)|webServer/, path);
  }
});

test("the marker names the verb that runs the suite: mise e2e at the repo's root, with the app's name", async () => {
  const marker = textOf(await render(), 'PLEXUS.md');
  assert.match(marker, /`mise e2e <app>` at the repo's root/);
  assert.doesNotMatch(marker, /mise :e2e/);
});

test('the marker and the spec are written once, the rest is merged', async () => {
  const result = await render();
  const once = ['PLEXUS.md', 'specs/home.spec.ts'];
  for (const [path, origin] of result.files)
    assert.equal(origin.policy, once.includes(path) ? 'born-once' : 'merge', path);
});

test('the marker has no frontmatter, which plx writes, and nothing runs at birth', async () => {
  const result = await render();
  assert.ok(!textOf(result, 'PLEXUS.md').startsWith('---'));
  assert.deepEqual(result.birth, []);
});

test('repo-turbo makes room for suites: e2e/* is a workspace glob, and its package files are sources of install', async () => {
  const result = await renderBundled(['repo-turbo'], { tenant: 'acme' });
  const packages = /^packages:\n((?: {2}- .*\n)+)/m.exec(textOf(result, 'pnpm-workspace.yaml'))?.[1] ?? '';
  const globs = [...packages.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
  assert.ok(globs.includes('e2e/*'), globs.join(' '));
  const sources = /^sources = \[(.*)\]$/m.exec(textOf(result, 'mise.toml').split('[tasks.install]')[1] ?? '')?.[1];
  for (const glob of globs)
    assert.match(sources ?? '', new RegExp(`"${glob.replace('*', '\\*')}/package\\.json"`), glob);
});
