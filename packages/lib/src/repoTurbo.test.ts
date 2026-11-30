import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { templatesRoot } from './templatesRoot.ts';
import { generatedFrom, pathsOf, renderBundled, textOf } from './testing/bundled.ts';

/** The tools a `mise.toml` pins, by key, in order. */
const toolsOf = (mise: string): string[] =>
  (/^\[tools\]\n([^[]*)/m.exec(mise)?.[1] ?? '')
    .split('\n')
    .map((line) => /^("[^"]+"|[\w-]+) = /.exec(line)?.[1] ?? '')
    .filter(Boolean);

const render = (answers: Record<string, unknown> = {}) => renderBundled(['repo-turbo'], { tenant: 'acme', ...answers });

const COMMON = [
  '.github/workflows/on_pr.yml',
  '.github/workflows/on_push.yml',
  '.gitignore',
  'PLEXUS.md',
  'biome.json',
  'hk.pkl',
  'mise.toml',
  'package.json',
  'packages/.gitkeep',
  'pnpm-workspace.yaml',
  'turbo.json',
  'turbow',
];

test('an app repo is rendered with its apps directory and its commit workflows', async () => {
  const result = await render();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    pathsOf(result),
    [
      ...COMMON,
      '.dockerignore',
      '.github/workflows/housekeeping.yml',
      '.github/workflows/on_commit.yml',
      'apps/.gitkeep',
    ].sort(),
  );
});

test('a package repo has changesets instead of apps and the commit workflows', async () => {
  const result = await render({ publishes_packages: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(pathsOf(result), [...COMMON, '.changeset/config.json'].sort());
});

test('the housekeeping workflow follows the registry, which follows the strategy', async () => {
  const github = await render({ ci_strategy: 'github' });
  assert.equal(github.answers.ci_registry, 'ghcr');
  assert.ok(github.files.has('.github/workflows/housekeeping.yml'));
  const hybrid = await render({ ci_strategy: 'hybrid', alerts_email: 'ops@acme.example' });
  assert.equal(hybrid.answers.ci_registry, 'own');
  assert.equal(hybrid.answers.alerts_email, 'ops@acme.example');
  assert.ok(!hybrid.files.has('.github/workflows/housekeeping.yml'));
});

test('the answers of a plain app repo are the questions’ defaults', async () => {
  const result = await render();
  assert.deepEqual(result.answers, {
    tenant: 'acme',
    publishes_packages: false,
    private_packages_scope: '',
    ci_strategy: 'github',
    ci_registry: 'ghcr',
    ci_overlay: 'none',
    display_versions: false,
    postgres: '',
  });
});

test('a package repo is asked where it publishes and nothing about CI registries', async () => {
  const result = await render({ publishes_packages: true });
  assert.equal(result.answers.package_registry, 'npm');
  assert.ok(!('ci_registry' in result.answers));
  assert.ok(!('display_versions' in result.answers));
  const github = await render({ publishes_packages: true, package_registry: 'github' });
  assert.match(textOf(github, 'PLEXUS.md'), /the forge's package registry, private to the tenant,/);
});

test('the tenant is required, and the error carries its help', async () => {
  const result = await renderBundled(['repo-turbo'], {});
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0]?.question, 'tenant');
  assert.match(result.errors[0]?.message ?? '', /Tenant slug/);
});

test('a private packages scope is empty or like @acme', async () => {
  for (const scope of ['', '@acme', '@a0._-b'])
    assert.deepEqual((await render({ private_packages_scope: scope })).errors, []);
  for (const scope of ['acme', '@', '@-acme', '@Acme', '@ac me', '@acme/x']) {
    const { errors } = await render({ private_packages_scope: scope });
    assert.equal(errors.length, 1, scope);
    assert.equal(errors[0]?.question, 'private_packages_scope', scope);
    assert.match(errors[0]?.message ?? '', /A scope, as in @acme-corp, or empty/);
  }
});

test('a scope with a trailing newline is refused', async () => {
  const { errors } = await render({ private_packages_scope: '@acme\n' });
  assert.equal(errors[0]?.question, 'private_packages_scope');
});

test('the major of a display version is 1 or higher', async () => {
  for (const major of [1, 3]) assert.deepEqual((await render({ display_versions: true, major })).errors, []);
  for (const major of [0, -1]) {
    const { errors } = await render({ display_versions: true, major });
    assert.equal(errors[0]?.question, 'major', `${major}`);
    assert.match(errors[0]?.message ?? '', /A major, 1 or higher/);
  }
});

test('only a choice of the question is an answer', async () => {
  for (const answers of [{ ci_strategy: 'cloud' }, { ci_overlay: 'wireguard' }, { ci_registry: 'docker' }]) {
    assert.equal((await render(answers)).errors.length, 1);
  }
});

test('the marker is written once, and without frontmatter, which plx writes', async () => {
  const result = await render({ display_versions: true });
  assert.equal(result.files.get('PLEXUS.md')?.policy, 'born-once');
  assert.ok(!textOf(result, 'PLEXUS.md').startsWith('---'));
  assert.match(textOf(result, 'PLEXUS.md'), /^- An app repo of `acme`/);
  assert.match(textOf(result, 'PLEXUS.md'), /Display versions \(PLX-Releases\)/);
  for (const [path, origin] of result.files) if (path !== 'PLEXUS.md') assert.equal(origin.policy, 'merge', path);
});

test('no answers file is rendered', async () => {
  assert.ok(![...(await render()).files.keys()].some((path) => path.includes('answers')));
});

test('a new repo is born with git, mise and the two exact toolchain pins', async () => {
  assert.deepEqual(
    (await render()).birth.map((b) => b.command),
    [
      ['git', 'init'],
      ['mise', 'trust'],
      ['mise', 'install'],
      ['mise', 'exec', '--', 'npx', 'corepack', 'use', 'pnpm@12'],
      ['mise', 'exec', '--', 'pnpm', 'add', '--workspace-root', '--save-dev', '--save-exact', '@biomejs/biome'],
    ],
  );
});

test('the repo pins no Python or uv, which nothing in it needs', async () => {
  const mise = textOf(await render(), 'mise.toml');
  assert.deepEqual(toolsOf(mise), ['node', 'hk', '"npm:@plexus-ms/cli"', '"npm:@plexus-ms/cli-ci"']);
});

test('the marker says the version is its own, and the pin follows it', async () => {
  const marker = textOf(await render(), 'PLEXUS.md');
  assert.match(
    marker,
    /The Plexus version the repo is on is the `version` of this marker, and its `plx` pin in `mise.toml` follows it;/,
  );
  assert.doesNotMatch(marker, /is its `plx` pin/);
});

test('a generated file says its template lives in tooling', async () => {
  const lines = generatedFrom(await render({ ci_strategy: 'hybrid' }));
  assert.ok(lines.length > 0);
  for (const [path, line] of lines)
    assert.match(
      line,
      /^# Generated from plexus-ms\/tooling, templates\/repo-turbo(\.|: edit the template, never this file\.)$/,
      path,
    );
});

test('no turbo input names an answers file', async () => {
  assert.doesNotMatch(textOf(await render(), 'turbo.json'), /answers/);
});

// The five verbs, the task graph and the hooks (§ 1 and § 6 of the decisions, PLX-Repo).

/** The body of the task `name` in a rendered `mise.toml`, up to the next table. */
const taskOf = (mise: string, name: string): string =>
  new RegExp(`^\\[tasks\\.${name}\\]\\n([\\s\\S]*?)(?=^\\[[a-z]|(?![\\s\\S]))`, 'm').exec(mise)?.[1] ?? '';

/** What a task runs: its body from `run =` on, which leaves out its description. */
const runOf = (mise: string, name: string): string => {
  const body = taskOf(mise, name);
  return body.slice(body.indexOf('run ='));
};

/** The names of a rendered `mise.toml`'s tasks. */
const tasksOf = (mise: string): string[] => [...mise.matchAll(/^\[tasks\.([\w-]+)\]/gm)].map((m) => m[1] ?? '');

/** The tasks of a rendered `turbo.json`. */
const turboOf = (result: Awaited<ReturnType<typeof render>>) =>
  // Turbo reads comments in turbo.json, on lines of their own here.
  JSON.parse(textOf(result, 'turbo.json').replace(/^\s*\/\/.*$/gm, '')).tasks as Record<
    string,
    { dependsOn?: string[]; inputs?: string[]; env?: string[]; passThroughEnv?: string[]; cache?: boolean }
  >;

const SHAPES = [{}, { publishes_packages: true }];

test('a repo has the five verbs as root tasks, each taking an optional name, and no verify', async () => {
  for (const answers of SHAPES) {
    const mise = textOf(await render(answers), 'mise.toml');
    const tasks = tasksOf(mise);
    for (const verb of ['dev', 'build', 'check', 'test', 'e2e']) {
      assert.ok(tasks.includes(verb), `${verb} ${JSON.stringify(answers)}`);
      assert.match(taskOf(mise, verb), /^usage = .*\[name\]/m, verb);
    }
    assert.ok(!tasks.includes('verify'), 'no verify task');
  }
});

test('no rendered file but the workflows mentions verify', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    for (const path of pathsOf(result))
      if (!path.startsWith('.github/workflows/')) assert.doesNotMatch(textOf(result, path), /verify/i, path);
  }
});

test('check is lint, then plx doctor, then the check of Turbo', async () => {
  for (const answers of SHAPES) {
    const run = runOf(textOf(await render(answers), 'mise.toml'), 'check');
    const at = (needle: RegExp) => run.search(needle);
    assert.ok(at(/mise run lint/) >= 0 && at(/plx doctor/) > at(/mise run lint/), 'doctor after lint');
    assert.ok(at(/turbow \w+ run check/) > at(/plx doctor/), 'turbo after doctor');
    assert.doesNotMatch(run, /turbow \w+ run (test|build|e2e)/);
  }
});

test('test runs check, then the test of Turbo, in a run of its own', async () => {
  for (const answers of SHAPES) {
    const run = runOf(textOf(await render(answers), 'mise.toml'), 'test');
    assert.ok(
      run.search(/mise run check/) >= 0 && run.search(/turbow \w+ run test/) > run.search(/mise run check/),
      run,
    );
    assert.doesNotMatch(run, /turbow \w+ run (check|build|e2e)/);
  }
});

test('e2e runs the e2e of Turbo alone: it neither tests nor checks', async () => {
  for (const answers of SHAPES) {
    const run = runOf(textOf(await render(answers), 'mise.toml'), 'e2e');
    assert.match(run, /turbow \w+ run e2e/);
    assert.doesNotMatch(run, /mise run (test|check)|turbow \w+ run (check|test|build)/);
  }
});

test('the dependsOn of the graph hold data dependencies only', async () => {
  for (const answers of SHAPES) {
    const tasks = turboOf(await render(answers));
    for (const task of ['build', 'check', 'test', 'e2e']) assert.deepEqual(tasks[task]?.dependsOn, ['^build'], task);
    assert.equal(tasks.dev?.cache, false);
    assert.equal(tasks.dev?.dependsOn, undefined);
  }
});

test('test files are no input of build, and are an input of check and test', async () => {
  const tasks = turboOf(await render());
  assert.deepEqual(
    tasks.build?.inputs?.filter((input) => input.startsWith('!') && /test|spec|tests|vitest/.test(input)),
    ['!**/*.{test,spec}.*', '!**/{__tests__,__snapshots__}/**', '!tests/**', '!{vitest,playwright,jest}*.config.*'],
  );
  for (const task of ['check', 'test', 'e2e'])
    assert.ok(!tasks[task]?.inputs?.some((input) => /test|spec|vitest/.test(input)), task);
});

test('the platform is mise’s, in the env of no task of the root and in the global env of no one', async () => {
  const result = await render();
  assert.match(textOf(result, 'mise.toml'), /^PLX_PLATFORM = "\{\{ ?os\(\) ?\}\}-\{\{ ?arch\(\) ?\}\}"$/m);
  assert.doesNotMatch(textOf(result, 'turbo.json'), /PLX_PLATFORM|globalEnv|globalPassThroughEnv/);
});

test('no PostgreSQL is asked for unanswered: no pin, no variable, nothing declared by test and e2e', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    assert.doesNotMatch(textOf(result, 'mise.toml'), /conda|postgres/i);
    assert.doesNotMatch(textOf(result, 'turbo.json'), /POSTGRES/);
    const tasks = turboOf(result);
    for (const task of ['test', 'e2e']) assert.equal(tasks[task]?.env, undefined, task);
  }
});

test('answered, the version is pinned, its major is a variable of mise, and test and e2e declare it', async () => {
  for (const [postgres, major] of [
    ['18.6', '18'],
    ['17.12', '17'],
  ] as const)
    for (const answers of SHAPES) {
      const result = await render({ ...answers, postgres });
      assert.deepEqual(result.errors, []);
      const mise = textOf(result, 'mise.toml');
      assert.equal(toolsOf(mise).at(-1), '"conda:postgresql"');
      assert.match(mise, new RegExp(`^"conda:postgresql" = "${postgres.replace('.', '\\.')}"$`, 'm'));
      assert.match(mise, new RegExp(`^PLX_POSTGRES_MAJOR = "${major}"$`, 'm'));
      const tasks = turboOf(result);
      for (const task of ['test', 'e2e']) assert.deepEqual(tasks[task]?.env, ['PLX_POSTGRES_MAJOR'], task);
      for (const task of ['build', 'check', 'dev']) assert.equal(tasks[task]?.env, undefined, task);
    }
});

test('the major is derived from the answer and asked of no one', async () => {
  const result = await render({ postgres: '18.6' });
  assert.equal(result.answers.postgres, '18.6');
  assert.deepEqual(
    Object.keys(result.answers).filter((key) => /postgres/i.test(key)),
    ['postgres'],
  );
  const questions = readFileSync(join(templatesRoot(), 'repo-turbo', 'template.yml'), 'utf8');
  assert.doesNotMatch(questions, /postgres_major/i);
});

test('an answer is an exact version, major and minor, or empty', async () => {
  for (const postgres of ['', '18.6', '17.12', '9.6', '18.0', '10.10'])
    assert.deepEqual((await render({ postgres })).errors, [], postgres);
  for (const postgres of [
    '18',
    '18.6.1',
    'v18.6',
    '18.x',
    '18.',
    '.6',
    ' 18.6',
    '18.6\n',
    'latest',
    '18-6',
    '018.6',
    '18.06',
    '00.6',
    '18.00',
    '٣.٤',
    '１８.６',
  ]) {
    const { errors } = await render({ postgres });
    assert.equal(errors.length, 1, JSON.stringify(postgres));
    assert.equal(errors[0]?.question, 'postgres', JSON.stringify(postgres));
    assert.match(errors[0]?.message ?? '', /An exact version, major and minor, as in 18\.6, or empty/);
  }
});

test('no passthrough variable changes what is tested', async () => {
  const tasks = turboOf(await render({ postgres: '18.6' }));
  for (const task of ['test', 'e2e'])
    for (const name of tasks[task]?.passThroughEnv ?? [])
      assert.doesNotMatch(name, /DATABASE|URL|E2E_|POSTGRES/, `${task} passes ${name} through`);
});

test('pre-commit fixes lint on the staged files, then checks; pre-push tests', async () => {
  const hk = textOf(await render(), 'hk.pkl');
  const hook = (name: string) => new RegExp(`\\["${name}"\\] \\{([\\s\\S]*?)\\n  \\}`).exec(hk)?.[1] ?? '';
  const commit = hook('pre-commit');
  assert.match(commit, /fix = "mise :lint --write \{\{ files \}\}"/);
  assert.ok(commit.indexOf('["check"]') > commit.indexOf('["lint"]'), 'check follows lint');
  assert.match(commit, /\["check"\] \{[^}]*mise :check/);
  assert.match(
    commit,
    /\["check"\] \{\s*depends = "lint"/,
    'check waits for the fixing lint, which hk would run beside it',
  );
  const push = hook('pre-push');
  assert.match(push, /mise :test/);
  assert.doesNotMatch(push, /mise :check/);
});

test('a workflow asks _check.yml only for tasks the repo has', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    const tasks = tasksOf(textOf(result, 'mise.toml'));
    for (const path of pathsOf(result).filter((p) => p.startsWith('.github/workflows/')))
      for (const [, asked] of textOf(result, path).matchAll(/^ +tasks: (.+)$/gm))
        for (const task of (asked ?? '').split(' ')) assert.ok(tasks.includes(task), `${path} asks for ${task}`);
  }
});
