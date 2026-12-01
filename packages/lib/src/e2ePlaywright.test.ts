import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { merge, readTree, render as renderTrees, type Tree } from '@plexus-ms/cli-template';
import { templatesRoot } from './templatesRoot.ts';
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
    'run.ts',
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

test('the marker, the spec and run.ts are written once, the rest is merged', async () => {
  const result = await render();
  const once = ['PLEXUS.md', 'run.ts', 'specs/home.spec.ts'];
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

test("setup.ts says it is generated and that what the run needs goes in run.ts; run.ts says it is the repo's", async () => {
  const result = await render();
  const head = (path: string) => textOf(result, path).split('\n').slice(0, 4).join('\n');
  assert.match(head('setup.ts'), /^\/\/ Generated from plexus-ms\/tooling, templates\/e2e-playwright: /);
  assert.match(head('setup.ts'), /run\.ts/);
  assert.match(head('run.ts'), /the repo's own/);
  assert.match(head('run.ts'), /never touched by an update/);
});

test('run.ts as generated asks for nothing, and setup.ts names no setting of any app', async () => {
  const result = await render({ app: '@acme/shop' });
  assert.match(textOf(result, 'run.ts'), /return \{\};/);
  assert.doesNotMatch(textOf(result, 'run.ts'), /@acme\/shop/);
  // The names the setup gives values to are its own and Next's, never an app's.
  const named = [...textOf(result, 'setup.ts').matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+|PORT|HOSTNAME)\b(?=\s*[:=])/g)];
  assert.deepEqual([...new Set(named.map((m) => m[1]))].sort(), [
    'DATABASE_URL',
    'HOSTNAME',
    'NODE_ENV',
    'PLX_E2E_BASE_URL',
    'PORT',
  ]);
});

/** The template's render, its own run.ts replaced by `runTs` where given, or left out where null. */
async function suite(
  runTs?: string | null,
): Promise<{ tree: Tree; files: Awaited<ReturnType<typeof render>>['files'] }> {
  const template = new Map(await readTree(join(templatesRoot(), 'e2e-playwright')));
  if (runTs === null) {
    // The template before it had run.ts: neither the file nor its policy.
    template.delete('files/run.ts');
    const manifest = template.get('template.yml');
    assert.ok(manifest);
    const text = new TextDecoder().decode(manifest.bytes).replace(/^ {2}run\.ts: born-once\n/m, '');
    template.set('template.yml', { ...manifest, bytes: new TextEncoder().encode(text) });
  } else if (runTs !== undefined)
    template.set('files/run.ts', { bytes: new TextEncoder().encode(runTs), mode: 0o100644 });
  const result = await renderTrees([template], { app: '@acme/web' });
  assert.deepEqual(result.errors, []);
  return { tree: result.tree, files: result.files };
}

const noMerge = async () => {
  throw new Error('no file of these merges is merged by content');
};

test("an update leaves an edited run.ts alone, also where the template's own run.ts changes between the versions", async () => {
  const [old, next] = [await suite(), await suite('// the next version\nexport default () => ({});\n')];
  const edited = new TextEncoder().encode(
    '// the app says what its run needs\nexport default () => ({ env: { A: "b" } });\n',
  );
  const current = new Map(old.tree).set('run.ts', { bytes: edited, mode: 0o100644 });
  const merged = await merge(
    { old: old.tree, new: next.tree, current, files: { old: old.files, new: next.files } },
    noMerge,
  );
  assert.deepEqual(merged.tree.get('run.ts')?.bytes, edited);
  assert.deepEqual(
    merged.report.filter((entry) => entry.path === 'run.ts'),
    [{ path: 'run.ts', outcome: 'kept' }],
  );
});

test('a suite born before run.ts existed gets it as generated from its next update', async () => {
  const [old, next] = [await suite(null), await suite()];
  const merged = await merge(
    { old: old.tree, new: next.tree, current: old.tree, files: { old: old.files, new: next.files } },
    noMerge,
  );
  assert.deepEqual(merged.tree.get('run.ts')?.bytes, next.tree.get('run.ts')?.bytes);
  assert.deepEqual(
    merged.report.filter((entry) => entry.path === 'run.ts'),
    [{ path: 'run.ts', outcome: 'added' }],
  );
});

test("the marker says run.ts is the suite's own, and names every place its env reaches", async () => {
  const line = textOf(await render(), 'PLEXUS.md')
    .split('\n')
    .find((l) => l.includes('`run.ts`'));
  assert.ok(line);
  for (const place of ['migrate', 'seed', 'server', 'specs', 'further processes'])
    assert.match(line, new RegExp(place), place);
  assert.match(line, /suite's own/);
});

test("run.ts names the setup's names, which it may not set, and what Turbo lets it read", async () => {
  const text = textOf(await render(), 'run.ts');
  for (const name of ['DATABASE_URL', 'PORT', 'HOSTNAME', 'PLX_E2E_BASE_URL', 'NODE_ENV'])
    assert.match(text, new RegExp(`\\b${name}\\b`), name);
  assert.match(text, /turbo\.json/);
  assert.match(text, /\$TURBO_EXTENDS\$/);
});
