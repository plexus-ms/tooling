import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { type Answers, readTree } from '@plexus-ms/cli-template';
import { templatesRoot } from './templatesRoot.ts';
import { generatedFrom, renderAt, renderBundled, textOf } from './testing/bundled.ts';
import { CHOICES, distinct } from './testing/shapes.ts';

const REPOS = ['repo-turbo', 'repo-operations'] as const;
const FILES = ['.github/workflows/plx-update.yml', 'renovate.json'];

const beside = (repo: string, answers: Record<string, unknown> = {}) =>
  renderBundled([repo, 'updates'], { tenant: 'acme', ...answers });

/** The paths the template `name` writes in a render. */
const writtenBy = (result: Awaited<ReturnType<typeof beside>>, name: string) =>
  [...result.files].filter(([, origin]) => origin.template === name).map(([path]) => path);

test('beside either repo template it writes the workflow that runs plx update and the Renovate configuration', async () => {
  for (const repo of REPOS) {
    const result = await beside(repo);
    assert.deepEqual(result.errors, [], repo);
    assert.deepEqual(writtenBy(result, 'updates').sort(), FILES, repo);
    for (const path of FILES) assert.equal(result.files.get(path)?.policy, 'merge', `${repo}: ${path}`);
  }
});

test('a repo template alone writes neither file and asks neither question', async () => {
  for (const repo of REPOS) {
    const result = await renderBundled([repo], { tenant: 'acme' });
    assert.deepEqual(result.errors, [], repo);
    for (const path of FILES) assert.ok(!result.files.has(path), `${repo}: ${path}`);
    assert.ok(!('pr_reviewers' in result.answers), repo);
    assert.ok(!('update_max_age' in result.answers), repo);
    assert.deepEqual(result.unused, [], repo);
    const given = await renderBundled([repo], { tenant: 'acme', pr_reviewers: 'alice', update_max_age: 3 });
    assert.deepEqual(given.unused, ['pr_reviewers', 'update_max_age'], repo);
  }
});

test('it asks for the reviewers and the interval, by default nobody and seven days', async () => {
  for (const repo of REPOS) {
    const { answers } = await beside(repo);
    assert.equal(answers.pr_reviewers, '', repo);
    assert.equal(answers.update_max_age, 7, repo);
  }
});

test('the days before a minor version is taken are zero or more', async () => {
  for (const repo of REPOS) {
    assert.deepEqual((await beside(repo, { update_max_age: 0 })).errors, [], repo);
    const { errors } = await beside(repo, { update_max_age: -1 });
    assert.equal(errors[0]?.question, 'update_max_age', repo);
    assert.equal(errors[0]?.template, 'updates', repo);
  }
});

test('it reads the CI strategy and the strategy the jobs run under, which it needs from the repo template', async () => {
  const alone = await renderBundled(['updates'], {});
  assert.deepEqual(
    alone.errors.map((e) => e.question),
    ['ci_strategy', 'ci_jobs_strategy'],
  );
  assert.deepEqual(
    (await renderBundled(['updates'], { ci_strategy: 'github', ci_jobs_strategy: 'github' })).errors,
    [],
  );
  const byom = await beside('repo-turbo', { ci_strategy: 'byom' });
  assert.match(textOf(byom, '.github/workflows/plx-update.yml'), /strategy: \$\{\{ vars\.CI_STRATEGY \|\| 'byom' \}\}/);
});

test('what a repo publishes is read where a template asks it, and is nothing where none does', async () => {
  const plain = JSON.parse(textOf(await beside('repo-turbo'), 'renovate.json'));
  assert.deepEqual(plain.extends, ['github>plexus-ms/tooling//renovate/default']);
  assert.equal(plain.packageRules, undefined);
  const library = JSON.parse(
    textOf(await beside('repo-turbo', { publishes_packages: true, private_packages_scope: '@acme' }), 'renovate.json'),
  );
  assert.deepEqual(library.extends, [
    'github>plexus-ms/tooling//renovate/default',
    'github>plexus-ms/tooling//renovate/library',
  ]);
  assert.deepEqual(library.packageRules[0].matchPackageNames, ['@acme/**']);
  const operations = JSON.parse(textOf(await beside('repo-operations'), 'renovate.json'));
  assert.deepEqual(operations.extends, [
    'github>plexus-ms/tooling//renovate/default',
    'github>plexus-ms/tooling//renovate/operations',
  ]);
  assert.equal(operations.packageRules, undefined);
});

test('the reviewers are asked of the update bot too', async () => {
  for (const repo of REPOS) {
    const none = JSON.parse(textOf(await beside(repo), 'renovate.json'));
    assert.equal(none.reviewers, undefined, repo);
    const two = JSON.parse(textOf(await beside(repo, { pr_reviewers: 'alice, bob' }), 'renovate.json'));
    assert.deepEqual(two.reviewers, ['alice', 'bob'], repo);
  }
});

test('its workflow says it is generated from the updates template', async () => {
  for (const repo of REPOS) {
    const lines = generatedFrom(await beside(repo)).filter(([path]) => FILES.includes(path));
    assert.deepEqual(
      lines,
      [
        [
          '.github/workflows/plx-update.yml',
          '# Generated from plexus-ms/tooling, templates/updates: edit the template, never this file.',
        ],
      ],
      repo,
    );
  }
});

test('it has no birth commands of its own', async () => {
  for (const repo of REPOS)
    assert.deepEqual(
      (await beside(repo)).birth.filter((b) => b.template === 'updates'),
      [],
      repo,
    );
});

test('each repo template renders without updates in every answer shape, and no file of it names a file updates writes', async () => {
  const decoder = new TextDecoder();
  for (const repo of REPOS) {
    const alone = [await readTree(join(templatesRoot(), repo))];
    const both = [...alone, await readTree(join(templatesRoot(), 'updates'))];
    const shapes = distinct(CHOICES[repo], (answers: Answers) => renderAt(alone, answers));
    assert.ok(shapes.length > 10, `${repo}: ${shapes.length} shapes`);
    for (const { answers, result } of shapes) {
      const shape = `${repo} ${JSON.stringify(answers)}`;
      assert.deepEqual(result.errors, [], shape);
      const missing = [...renderAt(both, answers).files.keys()].filter((path) => !result.files.has(path));
      assert.deepEqual(missing.sort(), FILES, shape);
      for (const [path, { bytes }] of result.tree)
        for (const gone of missing)
          assert.ok(!decoder.decode(bytes).includes(basename(gone)), `${shape}: ${path} names ${gone}`);
    }
  }
});

test("a package repo's pull requests write the update bot's changesets only where updates is beside it", async () => {
  const job = /^ {2}changeset:\n/m;
  for (const private_packages_scope of ['', '@acme']) {
    const answers = { tenant: 'acme', publishes_packages: true, private_packages_scope };
    const onPr = async (templates: string[]) =>
      textOf(await renderBundled(templates, answers), '.github/workflows/on_pr.yml');
    assert.match(await onPr(['repo-turbo', 'updates']), job, private_packages_scope);
    assert.doesNotMatch(await onPr(['repo-turbo']), job, private_packages_scope);
  }
});

test("a package repo's pull-request workflow without updates does not mention the changeset job", async () => {
  const answers = { tenant: 'acme', publishes_packages: true };
  const onPr = textOf(await renderBundled(['repo-turbo'], answers), '.github/workflows/on_pr.yml');
  assert.doesNotMatch(onPr, /changeset job/);
});
