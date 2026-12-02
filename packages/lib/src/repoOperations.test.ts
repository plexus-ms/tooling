import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatedFrom, pathsOf, renderBundled, runOf, taskOf, tasksOf, textOf } from './testing/bundled.ts';

/** The tools a `mise.toml` pins, by key, in order. */
const toolsOf = (mise: string): string[] =>
  (/^\[tools\]\n([^[]*)/m.exec(mise)?.[1] ?? '')
    .split('\n')
    .map((line) => /^("[^"]+"|[\w-]+) = /.exec(line)?.[1] ?? '')
    .filter(Boolean);

const render = (answers: Record<string, unknown> = {}) =>
  renderBundled(['repo-operations'], { tenant: 'acme', ...answers });

const COMMON = [
  '.github/workflows/deploy.yml',
  '.github/workflows/on_commit.yml',
  '.github/workflows/on_pr.yml',
  '.gitignore',
  'PLEXUS.md',
  'ansible-playbookw',
  'ansible.cfg',
  'apps/.gitkeep',
  'hk.pkl',
  'inventory/group_vars/all.yml',
  'inventory/group_vars/platform.yml',
  'inventory/hosts.yml',
  'mise.toml',
  'platform.yml',
  'requirements.yml',
  'secrets.env',
];

test('an operations repo that buys its hosts and runs CI on the forge has the common files only', async () => {
  const result = await render();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(pathsOf(result), [...COMMON].sort());
});

test('an infrastructure layer adds its playbook', async () => {
  const result = await render({ infrastructure: true });
  assert.deepEqual(pathsOf(result), [...COMMON, 'infrastructure.yml'].sort());
  assert.match(textOf(result, 'inventory/hosts.yml'), /^proxmox:$/m);
});

test('runner hosts of the tenant’s own add the CI playbook only for a tenant that still runs one by playbook', async () => {
  const byom = await render({ ci_strategy: 'byom' });
  assert.deepEqual(byom.errors, []);
  assert.ok(!pathsOf(byom).includes('ci.yml'));
  const kept = await render({ ci_strategy: 'byom', ci_playbook: true });
  assert.deepEqual(kept.errors, []);
  assert.ok(pathsOf(kept).includes('ci.yml'));
});

test('the task ci, the group ci and the syntax check of ci.yml follow the same answer', async () => {
  const had = (result: Awaited<ReturnType<typeof render>>) => ({
    task: tasksOf(textOf(result, 'mise.toml')).includes('ci'),
    group: /^ci:$/m.test(textOf(result, 'inventory/hosts.yml')),
    syntax: textOf(result, 'mise.toml').includes('--syntax-check ci.yml'),
    marker: textOf(result, 'PLEXUS.md').includes('`mise :ci`'),
  });
  const all = (on: boolean) => ({ task: on, group: on, syntax: on, marker: on });
  assert.deepEqual(had(await render({ ci_strategy: 'byom' })), all(false));
  assert.deepEqual(had(await render({ ci_strategy: 'byom', ci_playbook: true })), all(true));
  assert.deepEqual(had(await render({ ci_strategy: 'hybrid' })), all(true), 'an old name keeps what it has');
  assert.deepEqual(had(await render()), all(false));
});

test('no file holds anything of the registry pair or its question', async () => {
  for (const ci_strategy of ['github', 'byom'] as const) {
    const result = await render({ ci_strategy, alerts_email: 'ops@acme.example' });
    for (const path of pathsOf(result))
      assert.doesNotMatch(
        textOf(result, path),
        /ci_registry|CI_REGISTRY|plx-ci registry|registry rotate|bucket-registry|:500[01]\b|registry buckets/,
        `${path} ${ci_strategy}`,
      );
  }
});

test('the answers are the questions’ defaults, and the org follows the tenant', async () => {
  assert.deepEqual((await render()).answers, {
    tenant: 'acme',
    github_org: 'acme',
    infrastructure: false,
    ci_strategy: 'github',
    ci_overlay: 'none',
    housekeeping: false,
  });
  const byom = await render({ ci_strategy: 'byom', github_org: 'acme-gh' });
  assert.equal(byom.answers.github_org, 'acme-gh');
});

test('the tenant is required, and the error carries its help', async () => {
  const result = await renderBundled(['repo-operations'], {});
  // The org defaults to the tenant, so its question fails with it.
  assert.deepEqual(
    result.errors.map((e) => e.question),
    ['tenant', 'github_org'],
  );
  assert.match(result.errors[0]?.message ?? '', /Tenant slug/);
});

test('only a choice of the question is an answer', async () => {
  for (const answers of [{ ci_strategy: 'cloud' }, { ci_overlay: 'wireguard' }]) {
    assert.equal((await render(answers)).errors.length, 1);
  }
});

test('the playbook wrapper stays executable', async () => {
  assert.equal((await render()).tree.get('ansible-playbookw')?.mode, 0o100755);
  assert.equal((await render()).tree.get('ansible.cfg')?.mode, 0o100644);
});

test('the marker is written once, and without frontmatter, which plx writes', async () => {
  const result = await render();
  assert.equal(result.files.get('PLEXUS.md')?.policy, 'born-once');
  assert.match(textOf(result, 'PLEXUS.md'), /^- The operations repo of `acme`/);
  for (const [path, origin] of result.files) if (path !== 'PLEXUS.md') assert.equal(origin.policy, 'merge', path);
});

test('no answers file is rendered', async () => {
  assert.ok(![...(await render()).files.keys()].some((path) => path.includes('answers')));
});

test('a new repo is born with git and mise', async () => {
  assert.deepEqual(
    (await render()).birth.map((b) => b.command),
    [
      ['git', 'init'],
      ['mise', 'trust'],
      ['mise', 'install'],
    ],
  );
});

test('the repo keeps Python and uv, which Ansible is built through', async () => {
  const mise = textOf(await render(), 'mise.toml');
  assert.deepEqual(toolsOf(mise), ['node', 'hk', 'python', 'uv', 'ansible', '"npm:@plexus-ms/cli"']);
});

test('the marker says the version is its own, and the pin follows it', async () => {
  const marker = textOf(await render(), 'PLEXUS.md');
  assert.match(
    marker,
    /The Plexus version the repo is on is the `version` of this marker, and its `plx` pin in `mise.toml` follows it, the collections/,
  );
  assert.doesNotMatch(marker, /is its `plx` pin/);
});

test('a generated file says its template lives in tooling', async () => {
  const lines = generatedFrom(await render({ infrastructure: true, ci_strategy: 'byom' }));
  assert.ok(lines.length > 0);
  for (const [path, line] of lines)
    assert.match(
      line,
      /^# Generated from plexus-ms\/tooling, templates\/repo-operations(\.|: edit the template, never this file\.)$/,
      path,
    );
});

// --- the six verbs and the hooks (as repo-turbo has them) --------------------------------

const SHAPES = [{}, { infrastructure: true, ci_strategy: 'byom' }, { ci_strategy: 'byom', ci_overlay: 'netbird' }];

test('a repo has the six verbs as root tasks, each taking an optional name, and no verify', async () => {
  for (const answers of SHAPES) {
    const mise = textOf(await render(answers), 'mise.toml');
    const tasks = tasksOf(mise);
    for (const verb of ['dev', 'build', 'check', 'test', 'e2e', 'publish']) {
      assert.ok(tasks.includes(verb), `${verb} ${JSON.stringify(answers)}`);
      assert.match(taskOf(mise, verb), /^usage = .*\[name\]/m, verb);
    }
    assert.ok(!tasks.includes('verify'), 'no verify task');
  }
});

test('no rendered file mentions verify', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    for (const path of pathsOf(result)) assert.doesNotMatch(textOf(result, path), /verify/i, path);
  }
});

test('dev, build, e2e and publish are no-ops that pass; test runs check first and then has nothing to run', async () => {
  const mise = textOf(await render(), 'mise.toml');
  for (const verb of ['dev', 'build', 'e2e', 'publish'])
    assert.match(runOf(mise, verb), /^run = 'echo "\w+: nothing/, verb);
  assert.match(runOf(mise, 'test'), /^run = \[\s*'mise run check',\s*'echo "test: nothing/);
  assert.doesNotMatch(runOf(mise, 'e2e'), /mise run/, 'e2e runs alone');
});

test('pre-commit runs lint; pre-push runs test, which runs check first', async () => {
  const hk = textOf(await render(), 'hk.pkl');
  const hook = (name: string) => new RegExp(`\\["${name}"\\] \\{([\\s\\S]*?)\\n  \\}`).exec(hk)?.[1] ?? '';
  assert.match(hook('pre-commit'), /fix = "mise :lint --write \{\{ files \}\}"/);
  assert.doesNotMatch(hook('pre-commit'), /mise :(check|test)/);
  assert.match(hook('pre-push'), /mise :test/);
  assert.doesNotMatch(hook('pre-push'), /mise :check/);
});

test('the workflows call test, which runs check first, and only tasks the repo has', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    const tasks = tasksOf(textOf(result, 'mise.toml'));
    for (const path of ['.github/workflows/on_commit.yml', '.github/workflows/on_pr.yml']) {
      const asked = [...textOf(result, path).matchAll(/^ +tasks: (.+)$/gm)].map((m) => m[1]);
      assert.deepEqual(asked, ['test'], path);
      assert.ok(tasks.includes('test'));
    }
  }
});

// --- the runner hosts of the tenant: Terraform, and the playbook only for a tenant in transition (§ 7.14, § 10.4) ---

test('ci_playbook is asked of a tenant with runner hosts of its own, off for a new one', async () => {
  assert.equal('ci_playbook' in (await render()).answers, false, 'not asked where CI runs on the forge');
  assert.equal((await render({ ci_strategy: 'byom' })).answers.ci_playbook, false);
  assert.equal((await render({ ci_strategy: 'byom', ci_playbook: true })).answers.ci_playbook, true);
});

test('a tenant on an old name of byom is taken to still run its runner host by playbook', async () => {
  for (const ci_strategy of ['on-prem', 'hybrid'])
    assert.equal((await render({ ci_strategy })).answers.ci_playbook, true, ci_strategy);
  assert.equal((await render({ ci_strategy: 'on-prem', ci_playbook: false })).answers.ci_playbook, false);
});
