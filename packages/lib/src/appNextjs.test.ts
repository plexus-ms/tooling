import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { renderCommitSha } from './deploy.ts';
import { generatedFrom, pathsOf, renderBundled, textOf } from './testing/bundled.ts';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const render = (answers: Record<string, unknown> = {}) =>
  renderBundled(['app-nextjs'], { tenant: 'acme', name: '@acme/web', ...answers });

test('an app is rendered with its docker files and its source', async () => {
  const result = await render();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(pathsOf(result), [
    '.dockerignore',
    '.gitignore',
    'Dockerfile',
    'PLEXUS.md',
    'docker/compose.yaml',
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

test('the tenant is a read: the label of the compose file carries it, and nothing owns it here', async () => {
  const result = await render({ tenant: 'initech', profile: 'stateful' });
  assert.equal(textOf(result, 'docker/compose.yaml').match(/plexus\.tenant: initech/g)?.length, 2);
  assert.ok(!('tenant' in result.answers));
  assert.deepEqual(result.unused, []);
});

test('without the tenant, the render fails naming it', async () => {
  const result = await renderBundled(['app-nextjs'], { name: '@acme/web' });
  assert.ok(result.errors.some((e) => e.template === 'app-nextjs' && /tenant/.test(e.message)));
  assert.equal(result.tree.size, 0);
});

test('the name is required, and the error carries its help', async () => {
  const result = await renderBundled(['app-nextjs'], { tenant: 'acme' });
  assert.equal(result.errors[0]?.question, 'name');
  assert.match(result.errors[0]?.message ?? '', /App name/);
});

test('the profile is stateless unless the app says stateful', async () => {
  assert.equal((await render()).answers.profile, 'stateless');
  const stateless = await render({ profile: 'stateless' });
  assert.ok(!('migrate' in JSON.parse(textOf(stateless, 'package.json')).scripts));
  assert.doesNotMatch(textOf(stateless, 'docker/compose.yaml'), /migrate/);
  assert.doesNotMatch(textOf(stateless, 'PLEXUS.md'), /`migrate` and `seed`/);
  const stateful = await render({ profile: 'stateful' });
  const scripts = JSON.parse(textOf(stateful, 'package.json')).scripts;
  assert.ok('migrate' in scripts && 'seed' in scripts);
  assert.match(textOf(stateful, 'docker/compose.yaml'), /profiles: \["migrate"\]/);
  assert.match(textOf(stateful, 'PLEXUS.md'), /`migrate` and `seed`/);
});

test('the Dockerfile has one stage on the Debian slim base, which builds and installs nothing', async () => {
  const dockerfile = textOf(await render(), 'Dockerfile');
  assert.equal(dockerfile.match(/^FROM /gm)?.length, 1);
  assert.match(dockerfile, /^FROM node:\d+-slim@sha256:[0-9a-f]{64}$/m);
  assert.doesNotMatch(dockerfile, /^RUN /m);
});

test('the image copies the directory the build leaves from the app’s directory, and the context holds nothing else', async () => {
  const result = await render();
  assert.deepEqual(
    textOf(result, 'Dockerfile')
      .split('\n')
      .filter((line) => /^(COPY|ADD) /.test(line)),
    ['COPY --chown=node:node .next/standalone /repo'],
  );
  const ignored = textOf(result, '.dockerignore')
    .split('\n')
    .filter((line) => line && !line.startsWith('#'));
  assert.deepEqual(ignored, ['*', '!.next/standalone']);
});

test('a profile is one of the two the app contract names', async () => {
  for (const profile of ['stateless-app', 'stateful-app', 'both']) {
    assert.equal((await render({ profile })).errors[0]?.question, 'profile', profile);
  }
});

test('the source an author edits and the marker are written once, the rest is merged', async () => {
  const result = await render();
  const once = ['PLEXUS.md', 'src/app/healthz/route.ts', 'src/app/layout.tsx', 'src/app/page.tsx'];
  for (const [path, origin] of result.files)
    assert.equal(origin.policy, once.includes(path) ? 'born-once' : 'merge', path);
});

test('the marker names the verbs an app has, what its test script runs, and what its build leaves', async () => {
  const marker = textOf(await render(), 'PLEXUS.md');
  for (const verb of ['dev', 'build', 'check', 'test', 'e2e']) assert.match(marker, new RegExp(`mise :${verb} <app>`));
  // The repo's publish makes every app's image, and takes no app.
  assert.match(marker, /`mise :publish`/);
  assert.doesNotMatch(marker, /verify/);
  assert.match(marker, /`node --test`.*\*\*\/\*\.test\.\{cts,mts,ts\}/);
  assert.match(marker, /static files and `public\/`/);
});

test('an app has no publish script: the repo’s publish makes its image with plx-ci image at the root', async () => {
  for (const profile of ['stateless', 'stateful'])
    assert.ok(!('publish' in JSON.parse(textOf(await render({ profile }), 'package.json')).scripts), profile);
  assert.match(textOf(await render(), 'PLEXUS.md'), /no `publish` script.*`plx-ci image`/);
});

test('the marker has no frontmatter, which plx writes', async () => {
  assert.ok(!textOf(await render({ profile: 'stateful' }), 'PLEXUS.md').startsWith('---'));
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

test('the compose file asks the deploy verb for the commit, by the placeholder it pins, and for nothing else in the environment of web', async () => {
  for (const profile of ['stateless', 'stateful']) {
    const compose = textOf(await render({ profile }), 'docker/compose.yaml');
    const web = parse(compose).services.web;
    assert.deepEqual(Object.keys(web.environment), ['NODE_ENV', 'PLEXUS_COMMIT_SHA'], profile);
    assert.equal(web.environment.PLEXUS_COMMIT_SHA, '${PLEXUS_COMMIT_SHA:-}', profile);
    assert.equal(
      renderCommitSha(compose, SHA, 'c').match(new RegExp(`PLEXUS_COMMIT_SHA: "${SHA}"`))?.length,
      1,
      profile,
    );
  }
});
