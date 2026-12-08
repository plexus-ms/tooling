import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { templatesRoot } from './templatesRoot.ts';
import { generatedFrom, pathsOf, renderBundled, runOf, taskOf, tasksOf, textOf } from './testing/bundled.ts';

/** The tools a `mise.toml` pins, by key, in order. */
const toolsOf = (mise: string): string[] =>
  (/^\[tools\]\n([^[]*)/m.exec(mise)?.[1] ?? '')
    .split('\n')
    .map((line) => /^("[^"]+"|[\w-]+) = /.exec(line)?.[1] ?? '')
    .filter(Boolean);

const render = (answers: Record<string, unknown> = {}) => renderBundled(['repo-turbo'], { tenant: 'acme', ...answers });

const COMMON = [
  '.github/workflows/on_pr.yml',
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

test('an app repo is rendered with its apps directory and its commit workflows, and on_push once it declares an environment', async () => {
  const result = await render();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(pathsOf(result), [...COMMON, '.github/workflows/on_commit.yml', 'apps/.gitkeep'].sort());
  const declared = await render({ environments: { live: { promotes_from: 'main' } } });
  assert.deepEqual(
    pathsOf(declared),
    [...COMMON, '.github/workflows/on_commit.yml', '.github/workflows/on_push.yml', 'apps/.gitkeep'].sort(),
  );
});

test('a package repo has changesets instead of apps and the commit workflows', async () => {
  const result = await render({ publishes_packages: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(pathsOf(result), [...COMMON, '.changeset/config.json', '.github/workflows/on_push.yml'].sort());
});

test('no repo, in any shape, holds a housekeeping workflow, the ci_registry question, a registry command of plx-ci, a test-<hash> tag or a layer-cache flag', async () => {
  for (const ci_strategy of ['github', 'byom'])
    for (const publishes_packages of [false, true]) {
      const result = await render({ ci_strategy, publishes_packages });
      const shape = `${ci_strategy} ${publishes_packages}`;
      assert.ok(!result.files.has('.github/workflows/housekeeping.yml'), shape);
      for (const path of pathsOf(result))
        assert.doesNotMatch(
          textOf(result, path),
          /ci_registry|CI_REGISTRY|plx-ci registry|registry rotate|test-<hash>|--cache-(from|to)/,
          `${path} ${shape}`,
        );
    }
});

test('the answers of a plain app repo are the questions’ defaults', async () => {
  const result = await render();
  assert.deepEqual(result.answers, {
    tenant: 'acme',
    repo: '',
    publishes_packages: false,
    private_packages_scope: '',
    ci_strategy: 'github',
    ci_overlay: 'none',
    ci_service_account: true,
    postgres: '',
    turbo_cache_host: '',
    environments: {},
  });
});

test('the cache host is the one line PLX_TURBO_CACHE_HOST of mise.toml’s env, empty unless answered, in every repo', async () => {
  for (const answers of [{}, { publishes_packages: true }]) {
    const lines = async (host?: string) => {
      const mise = textOf(
        await render({ ...answers, ...(host === undefined ? {} : { turbo_cache_host: host }) }),
        'mise.toml',
      );
      return (/^\[env\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(mise)?.[1] ?? '')
        .split('\n')
        .filter((line) => line.includes('TURBO'));
    };
    assert.deepEqual(await lines(), ['PLX_TURBO_CACHE_HOST = ""'], JSON.stringify(answers));
    assert.deepEqual(await lines('ci-cache.example.internal'), ['PLX_TURBO_CACHE_HOST = "ci-cache.example.internal"']);
    assert.deepEqual(await lines('100.64.0.7'), ['PLX_TURBO_CACHE_HOST = "100.64.0.7"']);
  }
});

test('a cache host is empty or a host name or address, never a URL or a port', async () => {
  for (const host of ['', 'cache', 'ci-cache.example.internal', '100.64.0.7'])
    assert.deepEqual((await render({ turbo_cache_host: host })).errors, [], host);
  for (const host of ['http://cache', 'cache:8585', 'Cache', 'ca che', 'cache/', 'cache"', 'cache\n']) {
    const { errors } = await render({ turbo_cache_host: host });
    assert.equal(errors.length, 1, host);
    assert.equal(errors[0]?.question, 'turbo_cache_host', host);
    assert.match(errors[0]?.message ?? '', /A host name or IPv4 address, as in ci-cache\.example\.internal, or empty/);
  }
});

test('an app repo is asked whether its jobs are handed the service account token, a package repo is not', async () => {
  assert.equal((await render({ ci_service_account: false })).answers.ci_service_account, false);
  assert.ok(!('ci_service_account' in (await render({ publishes_packages: true })).answers));
});

test('a package repo is asked where it publishes', async () => {
  const result = await render({ publishes_packages: true });
  assert.equal(result.answers.package_registry, 'npm');
  const github = await render({ publishes_packages: true, package_registry: 'github' });
  assert.match(textOf(github, 'PLEXUS.md'), /the forge's package registry, private to the tenant,/);
});

test('the tenant is required, and the error carries its help', async () => {
  const result = await renderBundled(['repo-turbo'], {});
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0]?.question, 'tenant');
  assert.match(result.errors[0]?.message ?? '', /Tenant slug/);
});

test('the repo is named by an answer, empty until given, and a given name is a Compose project name', async () => {
  for (const repo of ['', 'shop', 'shop-2', 'shop_web', '0shop'])
    assert.deepEqual((await render({ repo })).errors, [], repo);
  for (const repo of ['Shop', '-shop', '_shop', 'shop.web', 'sh op', 'shop/web']) {
    const { errors } = await render({ repo });
    assert.equal(errors.length, 1, repo);
    assert.equal(errors[0]?.question, 'repo', repo);
    assert.match(errors[0]?.message ?? '', /A Compose project name/);
  }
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

test('only a choice of the question is an answer', async () => {
  for (const answers of [{ ci_strategy: 'cloud' }, { ci_overlay: 'wireguard' }]) {
    assert.equal((await render(answers)).errors.length, 1);
  }
});

test('the marker is written once, and without frontmatter, which plx writes', async () => {
  const result = await render();
  assert.equal(result.files.get('PLEXUS.md')?.policy, 'born-once');
  assert.ok(!textOf(result, 'PLEXUS.md').startsWith('---'));
  assert.match(textOf(result, 'PLEXUS.md'), /^- An app repo of `acme`/);
  for (const [path, origin] of result.files) if (path !== 'PLEXUS.md') assert.equal(origin.policy, 'merge', path);
});

test('no answers file is rendered', async () => {
  assert.ok(![...(await render()).files.keys()].some((path) => path.includes('answers')));
});

test('a new repo is born with git, mise and the two exact toolchain pins', async () => {
  assert.deepEqual(
    (await render()).birth.map((b) => b.command),
    [
      ['git', 'init', '--initial-branch=main'],
      ['mise', 'trust'],
      ['mise', 'install'],
      ['mise', 'exec', '--', 'npx', 'corepack', 'use', 'pnpm@12'],
      ['mise', 'exec', '--', 'pnpm', 'add', '--workspace-root', '--save-dev', '--save-exact', '@biomejs/biome'],
    ],
  );
});

test('the repo pins no Python or uv, which nothing in it needs; an app repo pins crane, which its image step runs', async () => {
  const pins = ['node', 'hk', '"npm:@plexus-ms/cli"', '"npm:@plexus-ms/cli-ci"'];
  assert.deepEqual(toolsOf(textOf(await render(), 'mise.toml')), [...pins, 'crane']);
  assert.deepEqual(toolsOf(textOf(await render({ publishes_packages: true }), 'mise.toml')), pins);
});

test('the marker says the version is its own, and the pin follows it', async () => {
  const marker = textOf(await render(), 'PLEXUS.md');
  assert.match(
    marker,
    /The Plexus version the repo is on is the `version` of this marker, and its `plx` pin in `mise.toml` follows it;/,
  );
  assert.doesNotMatch(marker, /is its `plx` pin/);
});

test('a generated file says its template lives in tooling, and a workflow names the package that carries it', async () => {
  for (const publishes_packages of [false, true]) {
    const lines = generatedFrom(await render({ ci_strategy: 'byom', publishes_packages }));
    assert.ok(lines.length > 0);
    for (const [path, line] of lines)
      if (path.startsWith('.github/workflows/'))
        assert.equal(
          line,
          '# Generated from templates/repo-turbo of @plexus-ms/cli: edit the template, never this file.',
        );
      else
        assert.match(
          line,
          /^# Generated from plexus-ms\/tooling, templates\/repo-turbo(\.|: edit the template, never this file\.)$/,
          path,
        );
  }
});

test('no turbo input names an answers file', async () => {
  assert.doesNotMatch(textOf(await render(), 'turbo.json'), /answers/);
});

// The six verbs, the task graph and the hooks (§ 1 and § 6 of the decisions, PLX-Repo).

/** The tasks of a rendered `turbo.json`. */
const turboOf = (result: Awaited<ReturnType<typeof render>>) =>
  // Turbo reads comments in turbo.json, on lines of their own here.
  JSON.parse(textOf(result, 'turbo.json').replace(/^\s*\/\/.*$/gm, '')).tasks as Record<
    string,
    { dependsOn?: string[]; inputs?: string[]; env?: string[]; passThroughEnv?: string[]; cache?: boolean }
  >;

const SHAPES = [{}, { publishes_packages: true }];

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

test('a repo renders no task for deploy, promote or release: they are commands of plx', async () => {
  for (const answers of SHAPES) {
    const mise = textOf(await render(answers), 'mise.toml');
    for (const task of ['deploy', 'promote', 'release'])
      assert.ok(!tasksOf(mise).includes(task), `${task} ${JSON.stringify(answers)}`);
    assert.doesNotMatch(mise, /git push origin/);
  }
});

test('no rendered file mentions verify', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    for (const path of pathsOf(result)) assert.doesNotMatch(textOf(result, path), /verify/i, path);
  }
});

test('check is lint, then plx doctor, then the check of Turbo', async () => {
  for (const answers of SHAPES) {
    const run = runOf(textOf(await render(answers), 'mise.toml'), 'check');
    const at = (needle: RegExp) => run.search(needle);
    assert.ok(at(/mise run lint/) >= 0 && at(/plx doctor/) > at(/mise run lint/), 'doctor after lint');
    assert.ok(at(/turbow [\w+]+ run check/) > at(/plx doctor/), 'turbo after doctor');
    assert.doesNotMatch(run, /turbow [\w+]+ run (test|build|e2e)/);
  }
});

test('test runs check, then the test of Turbo, in a run of its own', async () => {
  for (const answers of SHAPES) {
    const run = runOf(textOf(await render(answers), 'mise.toml'), 'test');
    assert.ok(
      run.search(/mise run check/) >= 0 && run.search(/turbow [\w+]+ run test/) > run.search(/mise run check/),
      run,
    );
    assert.doesNotMatch(run, /turbow [\w+]+ run (check|build|e2e)/);
  }
});

test('e2e runs the e2e of Turbo alone: it neither tests nor checks', async () => {
  for (const answers of SHAPES) {
    const run = runOf(textOf(await render(answers), 'mise.toml'), 'e2e');
    assert.match(run, /turbow [\w+]+ run e2e/);
    assert.doesNotMatch(run, /mise run (test|check)|turbow [\w+]+ run (check|test|build)/);
  }
});

test('publish runs the publish of Turbo and then plx-ci image at the root in an app repo, and changeset publish in a package repo, and no other verb', async () => {
  const app = runOf(textOf(await render(), 'mise.toml'), 'publish');
  assert.ok(app.search(/turbow trusted run publish/) >= 0, app);
  assert.ok(app.search(/^plx-ci image$/m) > app.search(/turbow trusted run publish/), 'every app is built first');
  // Every app's image, so the name is accepted and ignored: an app outside a filter would be imaged unbuilt.
  assert.doesNotMatch(app, /usage_name|--filter/);
  const packages = runOf(textOf(await render({ publishes_packages: true }), 'mise.toml'), 'publish');
  assert.match(packages, /changeset publish/);
  assert.doesNotMatch(packages, /turbow/);
  for (const run of [app, packages])
    assert.doesNotMatch(run, /mise run|turbow [\w+]+ run (check|test|build|e2e)/, 'publish runs no other verb');
});

test('the dependsOn of the graph hold data dependencies only', async () => {
  for (const answers of SHAPES) {
    const tasks = turboOf(await render(answers));
    for (const task of ['build', 'e2e']) assert.deepEqual(tasks[task]?.dependsOn, ['^build'], task);
    assert.equal(tasks.dev?.cache, false);
    assert.equal(tasks.dev?.dependsOn, undefined);
  }
});

test('check and test wait for no build in an app repo, whose packages export their source, and for the packages’ in a package repo', async () => {
  const app = turboOf(await render());
  const packages = turboOf(await render({ publishes_packages: true }));
  for (const task of ['check', 'test']) {
    // The transit of the project itself, a task that runs nothing and carries the hashes of what the project imports.
    assert.deepEqual(app[task]?.dependsOn, ['transit'], `${task} of an app repo`);
    assert.deepEqual(packages[task]?.dependsOn, ['^build'], `${task} of a package repo`);
  }
  assert.deepEqual(app.transit, { dependsOn: ['^transit'], inputs: app.test?.inputs }, 'of the transits it imports');
  assert.equal(packages.transit, undefined, 'a package repo has none');
});

test('publish is never cached and waits for the build of its own project only, in an app repo', async () => {
  const tasks = turboOf(await render());
  assert.equal(tasks.publish?.cache, false);
  assert.deepEqual(tasks.publish?.dependsOn, ['build']);
  assert.equal(
    turboOf(await render({ publishes_packages: true })).publish,
    undefined,
    'a package repo has no Turbo publish',
  );
});

test('publish is handed nothing and hashes nothing: the images are made outside Turbo', async () => {
  const { publish } = turboOf(await render());
  assert.equal(publish?.passThroughEnv, undefined);
  assert.equal(publish?.env, undefined);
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

test('a workflow runs only tasks the repo has', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    const tasks = tasksOf(textOf(result, 'mise.toml'));
    for (const path of pathsOf(result).filter((p) => p.startsWith('.github/workflows/'))) {
      const text = textOf(result, path);
      for (const [, task = ''] of text.matchAll(/run: mise run ([\w-]+)$/gm))
        assert.ok(tasks.includes(task), `${path} runs ${task}`);
    }
  }
});
