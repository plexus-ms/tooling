// planSync on scratch repos, as `plx update` calls it: the two sides of a site
// from two versions' templates, each rendered by its own side, and the version
// written into the root marker with the defaults. `apply`'s use of it is
// tested through `apply` (apply.test.ts).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { type Answers, readTree, render } from '@plexus-ms/cli-template';
import { planSync, type Source } from './index.ts';
import { type RenderTemplates, resolvedAnswers, type Templates } from './sync.ts';
import { templatesRoot } from './templatesRoot.ts';
import { APP_COMPOSE, CURRENT, REUSED, templatesBefore } from './testing/before.ts';
import { renderAt } from './testing/bundled.ts';
import { git, quietContext, repoWith, scratchDir, templatesAt, text, write } from './testing/siteRepo.ts';

const scratch = scratchDir('sync');
after(scratch.remove);

const BASKET = {
  manifest: ['name: basket', 'questions:', '  fruit:', '    type: str', ''].join('\n'),
  files: { 'list.txt.jinja': '{{ fruit }}s\nfresh\n' },
};
/** The basket of the next version: a question with a default, and a line more in its file. */
const BASKET_NEXT = {
  manifest: ['name: basket', 'questions:', '  fruit:', '    type: str', '  count:', '    default: 3', ''].join('\n'),
  files: { 'list.txt.jinja': '{{ count }} {{ fruit }}s\nfresh\n' },
};
const CRATE = {
  manifest: ['name: crate', 'reads:', '  count:', '    default: 1', ''].join('\n'),
  files: { 'crate.txt.jinja': 'a crate of {{ count }}\n' },
};

const marker = (keys: string) => `---\n${keys}---\n\n- A repo.\n`;
const ROOT = marker('version: 0.1.0\ntemplates: [basket]\nfruit: apple\n');
const basket: Source = { templates: ['basket'], answers: { fruit: 'apple' } };

test("planSync renders a side by that side's own render, the root first and its resolved answers given to the nested", async () => {
  const old = templatesAt(scratch.fresh('v1'), { basket: BASKET, crate: CRATE });
  const next = templatesAt(scratch.fresh('v2'), { basket: BASKET_NEXT, crate: CRATE });
  const repo = repoWith(scratch.fresh('repo'), {
    'PLEXUS.md': ROOT,
    'list.txt': 'apples\nfresh\n',
    'apps/x/PLEXUS.md': marker('templates: [crate]\n'),
    'apps/x/crate.txt': 'a crate of 1\n',
  });
  const given: { names: readonly string[]; answers: Answers }[] = [];
  // Another version's plx-template, as the caller would run it: here the engine on the templates of `next`.
  const renderNext = async (names: readonly string[], answers: Answers) => {
    given.push({ names, answers });
    const result = render(await Promise.all(names.map((n) => readTree(join(next, n)))), answers);
    return {
      rendered: { tree: result.tree, policies: result.files, answers: result.answers },
      errors: result.errors.map((e) => e.message),
    };
  };
  const crate: Source = { templates: ['crate'], answers: {} };
  const plan = await planSync(quietContext(), repo, { old: { root: old }, new: { root: next, render: renderNext } }, [
    { dir: 'apps/x', old: crate, new: crate },
    { dir: '.', old: basket, new: basket },
  ]);
  // Every render is given the declaration of the environments, computed, here of none.
  assert.deepEqual(given, [
    { names: ['basket'], answers: { fruit: 'apple', declared_environments: [] } },
    { names: ['crate'], answers: { fruit: 'apple', count: 3, declared_environments: [] } },
  ]);
  await plan.perform();
  assert.equal(text(repo, 'list.txt'), '3 apples\nfresh\n');
  assert.equal(text(repo, 'apps/x/crate.txt'), 'a crate of 3\n', "the root's new default reached the nested render");
  assert.equal(text(repo, 'apps/x/PLEXUS.md'), marker('templates: [crate]\n'), 'nothing written into it');
});

test("planSync lists the errors of a side's own render with the site and the side", async () => {
  const root = templatesAt(scratch.fresh('templates'), { basket: BASKET });
  const repo = repoWith(scratch.fresh('repo'), { 'PLEXUS.md': ROOT, 'list.txt': 'apples\nfresh\n' });
  const refuse = async () => ({ errors: ['a question without an answer (question size)'] });
  await assert.rejects(
    planSync(
      quietContext(),
      repo,
      { old: { root }, new: { root, render: refuse } },
      [{ dir: '.', old: basket, new: basket }],
      { labels: { old: 'the templates of 0.1.0', new: 'the templates of 0.2.0' } },
    ),
    { message: '.: a question without an answer (question size) [the templates of 0.2.0]' },
  );
  assert.equal(text(repo, 'list.txt'), 'apples\nfresh\n');
});

test('planSync writes the version into the root marker in the same splice as its defaults', async () => {
  const old = templatesAt(scratch.fresh('v1'), { basket: BASKET });
  const next = templatesAt(scratch.fresh('v2'), { basket: BASKET_NEXT });
  const repo = repoWith(scratch.fresh('repo'), { 'PLEXUS.md': ROOT, 'list.txt': 'apples\nfresh\n' });
  const plan = await planSync(
    quietContext(),
    repo,
    { old: { root: old }, new: { root: next } },
    [{ dir: '.', old: basket, new: basket }],
    { version: '0.2.0' },
  );
  assert.deepEqual(plan.sites[0]?.defaults, { count: 3 });
  await plan.perform();
  assert.equal(text(repo, 'PLEXUS.md'), marker('version: 0.2.0\ntemplates: [basket]\nfruit: apple\ncount: 3\n'));
  assert.equal(text(repo, 'list.txt'), '3 apples\nfresh\n');
});

test('planSync writes the version into a root marker that renders nothing, and nowhere under a dry run', async () => {
  const root = templatesAt(scratch.fresh('templates'), { basket: BASKET });
  const repo = repoWith(scratch.fresh('repo'), { 'PLEXUS.md': marker('version: 0.1.0\n') });
  const none: Source = { templates: [], answers: {} };
  const sites = [{ dir: '.', old: none, new: none, contextOnly: true }];
  const sides = { old: { root, version: '0.1.0' }, new: { root, version: '0.2.0' } };
  const dry = await planSync(quietContext({ yes: true, dryRun: true }), repo, sides, sites, { version: '0.2.0' });
  await dry.perform();
  assert.equal(text(repo, 'PLEXUS.md'), marker('version: 0.1.0\n'));
  const plan = await planSync(quietContext(), repo, sides, sites, { version: '0.2.0' });
  assert.deepEqual(plan.sites, [], 'the root is no site of the plan');
  await plan.perform();
  assert.equal(text(repo, 'PLEXUS.md'), marker('version: 0.2.0\n'));
});

test('planSync refuses a root default when a nested site lists a template it cannot read, and writes nothing', async () => {
  const old = templatesAt(scratch.fresh('v1'), { basket: BASKET });
  const next = templatesAt(scratch.fresh('v2'), { basket: BASKET_NEXT });
  const repo = repoWith(scratch.fresh('repo'), { 'PLEXUS.md': ROOT, 'list.txt': 'apples\nfresh\n' });
  await assert.rejects(
    planSync(
      quietContext(),
      repo,
      { old: { root: old }, new: { root: next } },
      [{ dir: '.', old: basket, new: basket }],
      { siblings: [{ dir: 'apps/x', templates: ['gone'], answers: {} }] },
    ),
    (error: Error) => {
      assert.match(error.message, /`count`/);
      assert.match(error.message, /template gone of apps\/x\/PLEXUS\.md cannot be read/);
      return true;
    },
  );
  assert.equal(text(repo, 'list.txt'), 'apples\nfresh\n');
  assert.equal(text(repo, 'PLEXUS.md'), ROOT);
});

test('planSync writes no default into a root it renders for the answers only', async () => {
  const old = templatesAt(scratch.fresh('v1'), { basket: BASKET, crate: CRATE });
  const next = templatesAt(scratch.fresh('v2'), { basket: BASKET_NEXT, crate: CRATE });
  const repo = repoWith(scratch.fresh('repo'), {
    'PLEXUS.md': ROOT,
    'list.txt': 'apples\nfresh\n',
    'apps/x/PLEXUS.md': marker('templates: [crate]\n'),
    'apps/x/crate.txt': 'a crate of 1\n',
  });
  const crate: Source = { templates: ['crate'], answers: {} };
  const plan = await planSync(quietContext(), repo, { old: { root: old }, new: { root: next } }, [
    { dir: '.', old: basket, new: basket, contextOnly: true },
    { dir: 'apps/x', old: crate, new: crate },
  ]);
  await plan.perform();
  assert.equal(text(repo, 'apps/x/crate.txt'), 'a crate of 3\n', "the root's new default reached the nested render");
  assert.equal(text(repo, 'PLEXUS.md'), ROOT, 'and is written nowhere');
  assert.equal(text(repo, 'list.txt'), 'apples\nfresh\n', 'the root is not merged');
});

test("planSync looks for a doubled key in the new side's templates, not the old side's", async () => {
  const lid = (declares: boolean) => ({
    manifest: ['name: lid', ...(declares ? ['questions:', '  count:', '    default: 5'] : []), ''].join('\n'),
    files: {},
  });
  const old = templatesAt(scratch.fresh('v1'), { basket: BASKET, lid: lid(false) });
  const next = templatesAt(scratch.fresh('v2'), { basket: BASKET_NEXT, lid: lid(true) });
  const repo = repoWith(scratch.fresh('repo'), { 'PLEXUS.md': ROOT, 'list.txt': 'apples\nfresh\n' });
  await assert.rejects(
    planSync(
      quietContext(),
      repo,
      { old: { root: old }, new: { root: next } },
      [{ dir: '.', old: basket, new: basket }],
      { siblings: [{ dir: 'apps/x', templates: ['lid'], answers: {} }] },
    ),
    /template lid of apps\/x\/PLEXUS\.md declares it too/,
  );
});

test('planSync names the paths a version drops that the user edited, which are kept as conflicted', async () => {
  const old = templatesAt(scratch.fresh('v1'), {
    basket: { ...BASKET, files: { ...BASKET.files, 'old.txt': 'old\n', 'gone.txt': 'gone\n' } },
  });
  const next = templatesAt(scratch.fresh('v2'), { basket: BASKET_NEXT });
  const repo = repoWith(scratch.fresh('repo'), {
    'PLEXUS.md': ROOT,
    'list.txt': 'apples\nmine\n',
    'old.txt': 'old, and edited\n',
    'gone.txt': 'gone\n',
  });
  const plan = await planSync(quietContext(), repo, { old: { root: old }, new: { root: next } }, [
    { dir: '.', old: basket, new: basket },
  ]);
  assert.deepEqual(plan.sites[0]?.report, [
    { path: 'gone.txt', outcome: 'deleted' },
    { path: 'list.txt', outcome: 'conflicted' },
    { path: 'old.txt', outcome: 'conflicted' },
  ]);
  assert.deepEqual(plan.dropped, { '.': ['old.txt'] }, 'the edited file the version drops, not the text conflict');
});

/** A template whose next version starts to pin a tool, at the end of its tools. */
const TOOLS = (tools: string) => ({
  manifest: 'name: tools\n',
  files: { 'mise.toml': `[tools]\nnode = "24"\nhk = "latest"\n${tools}\n[tasks.check]\nrun = "true"\n` },
});

test('planSync conflicts where the merge would leave a TOML file with a key that a repo already has twice', async () => {
  const old = templatesAt(scratch.fresh('v1'), { tools: TOOLS('') });
  const next = templatesAt(scratch.fresh('v2'), { tools: TOOLS('terraform = "1"\n') });
  const repo = repoWith(scratch.fresh('repo'), {
    'PLEXUS.md': marker('version: 0.1.0\ntemplates: [tools]\n'),
    'mise.toml': '[tools]\nnode = "24"\nterraform = "1.9.0" # ours\nhk = "latest"\n\n[tasks.check]\nrun = "true"\n',
  });
  const tools: Source = { templates: ['tools'], answers: {} };
  const plan = await planSync(quietContext(), repo, { old: { root: old }, new: { root: next } }, [
    { dir: '.', old: tools, new: tools },
  ]);
  await plan.perform();
  assert.deepEqual(plan.sites[0]?.report, [{ path: 'mise.toml', outcome: 'conflicted' }], text(repo, 'mise.toml'));
  assert.equal(plan.conflicted, 1);
  assert.equal(
    text(repo, 'mise.toml'),
    [
      '[tools]',
      'node = "24"',
      'terraform = "1.9.0" # ours',
      'hk = "latest"',
      '<<<<<<< current',
      '=======',
      'terraform = "1"',
      '>>>>>>> new render',
      '',
      '[tasks.check]',
      'run = "true"',
      '',
    ].join('\n'),
    "the template's line between markers, the repo's own where it was",
  );
});

/** The templates below `root` rendered as a version's plx renders them, with the variables of this workspace's version. */
const renderFrom =
  (root: string, version = CURRENT): RenderTemplates =>
  async (names, answers) => {
    const result = renderAt(await Promise.all(names.map((n) => readTree(join(root, n)))), answers, version);
    return {
      rendered: { tree: result.tree, policies: result.files, answers: result.answers },
      errors: result.errors.map((e) => e.message),
    };
  };

test('planSync conflicts in mise.toml where repo-operations starts to pin terraform after 0.134.1 and the repo pins it already', async () => {
  const into = scratch.fresh('before');
  mkdirSync(into);
  const before = templatesBefore(into, CURRENT, REUSED);
  const answers = { tenant: 'acme', ci_strategy: 'on-prem' };
  const old = await renderFrom(before)(['repo-operations'], answers);
  assert.deepEqual(old.errors, []);
  const files = Object.fromEntries(
    [...(old.rendered?.tree ?? [])].map(([path, entry]) => [path, Buffer.from(entry.bytes).toString()]),
  );
  const ours = 'terraform = "1.9.8" # ours';
  files['mise.toml'] = files['mise.toml']?.replace('node = "24"\n', `node = "24"\n${ours}\n`) ?? '';
  assert.ok(files['mise.toml'].includes(ours));
  files['PLEXUS.md'] = marker(
    `version: ${CURRENT}\ntemplates: [repo-operations]\ntenant: acme\nci_strategy: on-prem\n`,
  );
  const repo = repoWith(scratch.fresh('repo'), files);
  const site: Source = { templates: ['repo-operations'], answers };
  const plan = await planSync(
    quietContext(),
    repo,
    {
      old: { root: before, render: renderFrom(before) },
      new: { root: templatesRoot(), render: renderFrom(templatesRoot()) },
    },
    [{ dir: '.', old: site, new: site }],
  );
  await plan.perform();
  const mise = text(repo, 'mise.toml');
  assert.deepEqual(
    plan.sites[0]?.report.filter((e) => e.path === 'mise.toml'),
    [{ path: 'mise.toml', outcome: 'conflicted' }],
    mise,
  );
  const [outside, between] = mise
    .split(/^<<<<<<< current\n|^>>>>>>> new render\n/m)
    .reduce<[string, string]>(([o, b], part, i) => (i % 2 === 0 ? [o + part, b] : [o, b + part]), ['', '']);
  assert.deepEqual(outside.match(/^terraform = .*$/gm), [ours], "the repo's own pin, once, outside the markers");
  assert.match(
    between,
    /^=======\n(?:.*\n)*terraform = /m,
    "the template's pin between them, on the new render's side",
  );
});

test('a repo that kept its own terraform line at the crossing after 0.134.1 takes the next version with mise.toml clean', async () => {
  const into = scratch.fresh('before');
  mkdirSync(into);
  // The pins of 0.134.1 left as they were, so that the crossing moves them as a real one does.
  const before = templatesBefore(into, REUSED, REUSED);
  const answers = { tenant: 'acme', ci_strategy: 'on-prem' };
  const old = await renderFrom(before)(['repo-operations'], answers);
  const files = Object.fromEntries(
    [...(old.rendered?.tree ?? [])].map(([path, entry]) => [path, Buffer.from(entry.bytes).toString()]),
  );
  const ours = 'terraform = "1.9.8" # ours';
  files['mise.toml'] = files['mise.toml']?.replace('node = "24"\n', `node = "24"\n${ours}\n`) ?? '';
  files['PLEXUS.md'] = marker(`version: ${REUSED}\ntemplates: [repo-operations]\ntenant: acme\nci_strategy: on-prem\n`);
  const repo = repoWith(scratch.fresh('repo'), files);
  const site: Source = { templates: ['repo-operations'], answers };
  const cross = async (from: Templates, to: Templates) => {
    const plan = await planSync(quietContext(), repo, { old: from, new: to }, [{ dir: '.', old: site, new: site }]);
    await plan.perform();
    return plan.sites[0]?.report.find((e) => e.path === 'mise.toml')?.outcome;
  };
  const here = { root: templatesRoot(), render: renderFrom(templatesRoot()) };
  assert.equal(await cross({ root: before, render: renderFrom(before) }, here), 'conflicted');
  // Resolved as a person who keeps the repo's own pin does: the new render's side, without the template's terraform.
  const resolved = text(repo, 'mise.toml')
    .replace(/^<<<<<<< current\n(?:.*\n)*?=======\n((?:.*\n)*?)>>>>>>> new render\n/gm, '$1')
    .replace(/^terraform = (?!"1\.9\.8").*\n/m, '');
  assert.deepEqual(resolved.match(/^terraform = .*$/gm), [ours]);
  write(repo, { 'mise.toml': resolved });
  git(repo, 'commit', '-qam', 'resolved');
  const next = { root: templatesRoot(), render: renderFrom(templatesRoot(), '0.999.0') };
  const outcome = await cross(here, next);
  const mise = text(repo, 'mise.toml');
  assert.equal(outcome, 'clean', mise);
  assert.match(mise, /^"npm:@plexus-ms\/cli" = \{ version = "0\.999\.0"/m);
  assert.deepEqual(mise.match(/^terraform = .*$/gm), [ours]);
});

test('planSync renders each side with the variables its templates carry, in this process', async () => {
  const stamped = {
    manifest: ['name: basket', 'questions:', '  fruit:', '    type: str', ''].join('\n'),
    files: { 'list.txt.jinja': '{{ fruit }}s\nfresh\nat {{ _plexus_version }}\n' },
  };
  const [old, next] = [
    templatesAt(scratch.fresh('v1'), { basket: { ...stamped, variables: { _plexus_version: '0.1.0' } } }),
    templatesAt(scratch.fresh('v2'), { basket: { ...stamped, variables: { _plexus_version: '0.2.0' } } }),
  ];
  const repo = repoWith(scratch.fresh('repo'), { 'PLEXUS.md': ROOT, 'list.txt': 'apples\nfresh\nat 0.1.0\n' });
  const plan = await planSync(quietContext(), repo, { old: { root: old }, new: { root: next } }, [
    { dir: '.', old: basket, new: basket },
  ]);
  await plan.perform();
  assert.equal(text(repo, 'list.txt'), 'apples\nfresh\nat 0.2.0\n', 'the one line the version moves');
  assert.equal(plan.conflicted, 0);
});

test('a render in this process of templates that carry no variables fails naming the variable the template reads', async () => {
  const stamped = {
    manifest: ['name: basket', 'questions:', '  fruit:', '    type: str', ''].join('\n'),
    files: { 'list.txt.jinja': '{{ fruit }}s at {{ _plexus_version }}\n' },
  };
  const root = templatesAt(scratch.fresh('templates'), { basket: stamped });
  const repo = repoWith(scratch.fresh('repo'), { 'PLEXUS.md': ROOT, 'list.txt': 'apples at 0.1.0\n' });
  await assert.rejects(
    planSync(quietContext(), repo, { old: { root }, new: { root } } as never, [{ dir: '.', old: basket, new: basket }]),
    /`_plexus_version`/,
  );
});

test('resolvedAnswers renders with the variables the templates carry, so that the answers of a template that reads one resolve', async () => {
  const stamped = {
    manifest: ['name: basket', 'questions:', '  fruit:', '    type: str', '  count:', '    default: 3', ''].join('\n'),
    files: { 'list.txt.jinja': '{{ fruit }}s at {{ _plexus_version }}\n' },
  };
  const carrying = templatesAt(scratch.fresh('carrying'), {
    basket: { ...stamped, variables: { _plexus_version: '0.1.0' } },
  });
  assert.deepEqual(await resolvedAnswers(carrying, basket), { fruit: 'apple', count: 3 });
  const bare = templatesAt(scratch.fresh('bare'), { basket: stamped });
  assert.deepEqual(await resolvedAnswers(bare, basket), { fruit: 'apple' }, 'without them the render fails');
});

for (const [profile, migrates] of [
  ['stateful', true],
  ['stateless', false],
] as const)
  test(`an unedited ${profile} app of ${APP_COMPOSE}, which answered profile, keeps migrate and seed where it had them, and its marker is given migrates: ${migrates}`, async () => {
    const into = scratch.fresh('before');
    mkdirSync(into);
    const before = templatesBefore(into, CURRENT, APP_COMPOSE);
    const answers = { tenant: 'acme', name: 'web', profile };
    const old = await renderFrom(before)(['app-nextjs'], answers);
    assert.deepEqual(old.errors, []);
    const files = Object.fromEntries(
      [...(old.rendered?.tree ?? [])].map(([path, entry]) => [path, Buffer.from(entry.bytes).toString()]),
    );
    const scripts = JSON.parse(files['package.json'] ?? '{}').scripts;
    assert.equal('migrate' in scripts, migrates, 'as the old template rendered them');
    files['PLEXUS.md'] = marker(`templates: [app-nextjs]\nname: web\nprofile: ${profile}\n`);
    const repo = repoWith(scratch.fresh('repo'), files);
    const site: Source = { templates: ['app-nextjs'], answers: { name: 'web', profile } };
    const plan = await planSync(
      quietContext(),
      repo,
      {
        old: { root: before, render: renderFrom(before) },
        new: { root: templatesRoot(), render: renderFrom(templatesRoot()) },
      },
      [{ dir: '.', old: { ...site, answers }, new: site }],
    );
    await plan.perform();
    const report = plan.sites[0]?.report ?? [];
    assert.deepEqual(
      report.filter((e) => e.outcome === 'conflicted'),
      [],
    );
    const kept = JSON.parse(text(repo, 'package.json')).scripts;
    for (const script of ['migrate', 'seed']) assert.equal(script in kept, migrates, script);
    assert.match(text(repo, 'PLEXUS.md'), new RegExp(`\\nprofile: ${profile}\\nmigrates: ${migrates}\\n---\\n`));
  });
