import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatedFrom, pathsOf, renderBundled, textOf } from './testing/bundled.ts';

const render = (answers: Record<string, unknown> = {}) =>
  renderBundled(['app-nextjs'], { name: '@acme/web', ...answers });

test('an app is rendered with its Dockerfile and its source, and no compose file, which is its stack’s', async () => {
  const result = await render();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(pathsOf(result), [
    '.gitignore',
    'PLEXUS.md',
    'docker/Dockerfile',
    'next.config.ts',
    'package.json',
    'postcss.config.mjs',
    'src/app/healthz/route.ts',
    'src/app/layout.tsx',
    'src/app/page.tsx',
    'tsconfig.json',
    'turbo.json',
  ]);
});

test('the app’s name is in its package.json, its page and its marker', async () => {
  const result = await render({ name: '@acme/api' });
  assert.equal(JSON.parse(textOf(result, 'package.json')).name, '@acme/api');
  assert.match(textOf(result, 'src/app/page.tsx'), /<h1>@acme\/api<\/h1>/);
  assert.match(textOf(result, 'PLEXUS.md'), /^- `@acme\/api`, a Next\.js app/);
});

test('the app reads no answer of its repo: it renders without the tenant, which its stack carries', async () => {
  const result = await render();
  assert.deepEqual(result.errors, []);
  assert.ok(!('tenant' in result.answers));
  assert.deepEqual((await render({ tenant: 'acme' })).unused, ['tenant']);
});

test('the name is required, and the error carries its help', async () => {
  const result = await renderBundled(['app-nextjs'], {});
  assert.equal(result.errors[0]?.question, 'name');
  assert.match(result.errors[0]?.message ?? '', /App name/);
});

test('the app asks no profile, which is its stack’s, and carries migrate and seed only where it carries its stack’s migration', async () => {
  const plain = await render();
  assert.deepEqual(plain.answers, { name: '@acme/web', migrates: false });
  assert.ok(!('migrate' in JSON.parse(textOf(plain, 'package.json')).scripts));
  assert.doesNotMatch(textOf(plain, 'PLEXUS.md'), /`migrate` and `seed`/);
  const migrating = await render({ migrates: true });
  const scripts = JSON.parse(textOf(migrating, 'package.json')).scripts;
  assert.ok('migrate' in scripts && 'seed' in scripts);
  assert.match(scripts.migrate, /the migrate service in the compose file of its stack/);
  assert.match(textOf(migrating, 'PLEXUS.md'), /`migrate` and `seed`/);
});

test('a profile left in the marker from before the stacks is read, and a stateful one makes the app carry the migration unless it says otherwise', async () => {
  const left = await render({ profile: 'stateful' });
  assert.deepEqual(left.unused, []);
  assert.deepEqual(left.answers, { name: '@acme/web', migrates: true });
  assert.ok('migrate' in JSON.parse(textOf(left, 'package.json')).scripts);
  assert.equal((await render({ profile: 'stateless' })).answers.migrates, false);
  assert.equal((await render({ profile: 'stateful', migrates: false })).answers.migrates, false);
});

test('the Dockerfile has one stage on the Debian slim base, which builds and installs nothing', async () => {
  const dockerfile = textOf(await render(), 'docker/Dockerfile');
  assert.equal(dockerfile.match(/^FROM /gm)?.length, 1);
  assert.match(dockerfile, /^FROM node:\d+-slim@sha256:[0-9a-f]{64}$/m);
  assert.doesNotMatch(dockerfile, /^RUN /m);
});

test('the source an author edits and the marker are written once, the rest is merged', async () => {
  const result = await render();
  const once = ['PLEXUS.md', 'src/app/healthz/route.ts', 'src/app/layout.tsx', 'src/app/page.tsx'];
  for (const [path, origin] of result.files)
    assert.equal(origin.policy, once.includes(path) ? 'born-once' : 'merge', path);
});

test('the marker names the verbs an app has, what its test script runs, and what its build leaves', async () => {
  const marker = textOf(await render(), 'PLEXUS.md');
  for (const verb of ['dev', 'build', 'check', 'test', 'e2e', 'publish'])
    assert.match(marker, new RegExp(`mise :${verb} <app>`));
  assert.doesNotMatch(marker, /verify/);
  assert.match(marker, /`node --test`.*\*\*\/\*\.test\.\{cts,mts,ts\}/);
  assert.match(marker, /static files and `public\/`/);
});

test('the publish script calls the image helper of plx-ci, and nothing else', async () => {
  for (const profile of ['stateless', 'stateful'])
    assert.equal(
      JSON.parse(textOf(await render({ profile }), 'package.json')).scripts.publish,
      'plx-ci image',
      profile,
    );
  assert.match(textOf(await render(), 'PLEXUS.md'), /`publish` script.*`plx-ci image`/);
});

test('the marker has no frontmatter, which plx writes', async () => {
  assert.ok(!textOf(await render({ migrates: true }), 'PLEXUS.md').startsWith('---'));
});

test('no answers file is rendered, and no command is run at birth', async () => {
  const result = await render();
  assert.ok(![...result.files.keys()].some((path) => path.includes('answers')));
  assert.deepEqual(result.birth, []);
});

test('a generated file says its template lives in tooling', async () => {
  const lines = generatedFrom(await render());
  assert.ok(lines.length > 0);
  for (const [path, line] of lines)
    assert.match(
      line,
      /^# Generated from plexus-ms\/tooling, templates\/app-nextjs(\.|: edit the template, never this file\.)$/,
      path,
    );
});
